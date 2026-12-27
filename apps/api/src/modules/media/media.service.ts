import { Injectable, Logger } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stripEmoji } from '../../common/text';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAiCompatibleClient } from '@drscent/ai';
import { AppConfig } from '../../config/app-config.service';

export interface TranscriptionResult {
  text: string;
  engine: string;
  latencyMs: number;
}

/**
 * Voice and image understanding, plus voice replies.
 *
 * Everything is local: speech-to-text runs on whisper.cpp with Metal (model stays
 * resident in its server), text-to-speech uses the macOS voices, and ffmpeg converts
 * between WhatsApp's OGG/Opus and what each tool wants. Image understanding goes to the
 * same multimodal model the agent already uses.
 */
@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly llm: OpenAiCompatibleClient | null;
  /**
   * Google's free tier meters TTS per day (10 requests for the flash model). Once that is
   * spent, every call would burn a round-trip and still fail, adding seconds to a customer's
   * reply. After a quota error we stop asking for an hour and use the neural voice directly.
   */
  private geminiBlockedUntil = 0;

  constructor(private readonly config: AppConfig) {
    const conn = config.llmConnection;
    this.llm = new OpenAiCompatibleClient({
      baseUrl: conn.baseUrl,
      ...(conn.apiKey ? { apiKey: conn.apiKey } : {}),
      defaultModel: conn.defaultModel,
      timeoutMs: 45_000,
    });
    this.logger.log(
      `Media: whisper at ${config.whisperUrl} | TTS voices ar=${config.ttsVoiceAr} en=${config.ttsVoiceEn} | ffmpeg required`,
    );
  }

  /** Speech → text. Returns null when nothing intelligible was said. */
  async transcribe(bytes: Buffer, mimetype: string, language = 'auto'): Promise<TranscriptionResult | null> {
    const started = Date.now();
    const dir = await mkdtemp(join(tmpdir(), 'drscent-asr-'));
    try {
      const input = join(dir, `in.${extensionFor(mimetype)}`);
      const wav = join(dir, 'in.wav');
      await writeFile(input, bytes);
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav]);

      // whisper-server keeps the model in memory; one cold start would cost ~20s otherwise.
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(await readFile(wav))], { type: 'audio/wav' }), 'in.wav');
      form.append('response_format', 'json');
      form.append('language', language);

      const res = await fetch(this.config.whisperUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`whisper ${res.status}`);
      const payload = (await res.json()) as { text?: string };
      const text = (payload.text ?? '').trim();
      if (!text || /^\[.*\]$/.test(text)) return null;
      return { text, engine: 'whisper.cpp', latencyMs: Date.now() - started };
    } catch (err) {
      this.logger.error(`Transcription failed: ${err instanceof Error ? err.message : err}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Image → a short factual description that the text pipeline can act on. The model can
   * see (verified: a red circle is reported as "Red"), so this is one multimodal call.
   */
  async describeImage(bytes: Buffer, mimetype: string): Promise<string | null> {
    if (!this.llm) return null;
    try {
      const dataUrl = `data:${mimetype};base64,${bytes.toString('base64')}`;
      const result = await this.llm.complete(
        [
          {
            role: 'system',
            content:
              'You describe images for a perfume shop customer-service agent. Be literal and brief (max 60 words). ' +
              'If it is a product photo, name the type of product, any visible brand/text, size and colour. ' +
              'If it is an order screenshot or receipt, transcribe the order number, date, items and status. ' +
              'If it is damaged packaging, say what looks damaged. Never invent details that are not visible.',
          },
          { role: 'user', content: `[image:${dataUrl}] Describe this image.` },
        ],
        { maxTokens: 160, temperature: 0 },
      );
      const text = result.text.trim();
      return text || null;
    } catch (err) {
      this.logger.error(`Image understanding failed: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /** Text → WhatsApp voice note (OGG/Opus). Returns base64 + mimetype, or null. */
  async synthesize(text: string, language: 'ar' | 'en'): Promise<{ base64: string; mimetype: string } | null> {
    // A voice engine pronounces whatever it is given: "🙏" becomes the word "pray".
    // Strip before anything reaches TTS, regardless of what the model produced.
    const spoken = truncateForSpeech(stripEmoji(text), 600);

    if (this.config.ttsEngine === 'say') return this.synthesizeLocal(spoken, language);

    if (this.config.ttsEngine === 'gemini') {
      const natural = await this.synthesizeGemini(spoken, language);
      if (natural) return natural;
      this.logger.warn('Gemini TTS unavailable - using the free neural voice');
    }
    if (this.config.ttsEngine === 'elevenlabs') {
      const natural = await this.synthesizeElevenLabs(spoken, language);
      if (natural) return natural;
      this.logger.warn('ElevenLabs unavailable - using the free neural voice');
    }
    // Edge neural is free and needs no key, so it is the fallback for *every* cloud engine
    // above, not just when it was picked explicitly. Skipping it here meant a spent Gemini
    // quota dropped the customer straight onto the robotic macOS voice.
    const neural = await this.synthesizeNeural(spoken, language);
    if (neural) return neural;
    this.logger.warn('Neural TTS unavailable - falling back to the macOS voice');
    return this.synthesizeLocal(spoken, language);
  }

  /**
   * Gemini TTS (Google AI Studio, free tier): returns 24 kHz PCM, ffmpeg makes it OGG/Opus.
   * It is the only no-cost option that sounds like a person speaking Arabic rather than a
   * station announcement.
   */
  private async synthesizeGemini(
    text: string,
    language: 'ar' | 'en',
  ): Promise<{ base64: string; mimetype: string } | null> {
    const key = this.config.geminiApiKey;
    if (!key) {
      this.logger.warn('Gemini TTS not configured (GOOGLE_API_KEY missing)');
      return null;
    }
    if (Date.now() < this.geminiBlockedUntil) {
      const mins = Math.ceil((this.geminiBlockedUntil - Date.now()) / 60_000);
      this.logger.debug(`Gemini TTS cooling down after a quota error (${mins} min left)`);
      return null;
    }
    const voice = language === 'ar' ? this.config.geminiTtsVoiceAr : this.config.geminiTtsVoiceEn;
    const dir = await mkdtemp(join(tmpdir(), 'drscent-tts-gem-'));
    try {
      const pcm = join(dir, 'out.pcm');
      const ogg = join(dir, 'out.ogg');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.config.geminiTtsModel)}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        if (res.status === 429) {
          // Free-tier TTS is metered per day; honour Google's own retryDelay when it says so.
          const retry = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(detail);
          const ms = Math.min(retry ? Number(retry[1]) * 1000 : 3_600_000, 24 * 3_600_000);
          this.geminiBlockedUntil = Date.now() + ms;
          this.logger.warn(
            `Gemini TTS quota exhausted - paused ${Math.round(ms / 60_000)} min, using the neural voice`,
          );
        }
        throw new Error(`gemini tts ${res.status}: ${detail.slice(0, 160)}`);
      }
      const payload = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> } }>;
      };
      const audioParts =
        payload.candidates?.[0]?.content?.parts?.filter((p) => p.inlineData?.data) ?? [];
      const inline = audioParts[0]?.inlineData;
      if (!inline?.data) throw new Error('gemini tts returned no audio');
      if (audioParts.length > 1) {
        // The model can split one utterance across several parts. Taking only the first one
        // drops the end of the sentence, which is exactly how a voice note ends mid-word.
        this.logger.log(`Gemini TTS returned ${audioParts.length} audio parts - joining them`);
      }

      // mimeType looks like "audio/L16;codec=pcm;rate=24000" - honour the rate.
      const rate = Number(/rate=(\d+)/.exec(inline.mimeType ?? '')?.[1] ?? 24000);
      const pcmBytes = Buffer.concat(audioParts.map((p) => Buffer.from(p.inlineData!.data!, 'base64')));
      await writeFile(pcm, pcmBytes);
      await this.finishVoiceNote(pcm, ogg, ['-f', 's16le', '-ar', String(rate), '-ac', '1']);
      const bytes = await readFile(ogg);
      if (bytes.length < 1000) return null;
      return { base64: bytes.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
    } catch (err) {
      this.logger.error(`Gemini TTS failed: ${err instanceof Error ? err.message : err}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * ElevenLabs: the voice that actually sounds like a person speaking Gulf Arabic.
   * One POST returns MP3; ffmpeg turns it into WhatsApp's OGG/Opus.
   */
  private async synthesizeElevenLabs(
    text: string,
    language: 'ar' | 'en',
  ): Promise<{ base64: string; mimetype: string } | null> {
    const key = this.config.elevenLabsApiKey;
    const voiceId = language === 'ar' ? this.config.elevenLabsVoiceAr : this.config.elevenLabsVoiceEn;
    if (!key || !voiceId) {
      this.logger.warn(`ElevenLabs not configured for ${language} (key or voice id missing)`);
      return null;
    }

    const dir = await mkdtemp(join(tmpdir(), 'drscent-tts-11-'));
    try {
      const mp3 = join(dir, 'out.mp3');
      const ogg = join(dir, 'out.ogg');
      const res = await fetch(
        `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
        {
          method: 'POST',
          headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
          body: JSON.stringify({
            text,
            model_id: this.config.elevenLabsModel,
            voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.25, use_speaker_boost: true },
          }),
          signal: AbortSignal.timeout(45_000),
        },
      );
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`elevenlabs ${res.status}: ${detail.slice(0, 160)}`);
      }
      await writeFile(mp3, Buffer.from(await res.arrayBuffer()));
      await this.finishVoiceNote(mp3, ogg);
      const bytes = await readFile(ogg);
      if (bytes.length < 1000) return null;
      return { base64: bytes.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
    } catch (err) {
      this.logger.error(`ElevenLabs TTS failed: ${err instanceof Error ? err.message : err}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Microsoft Edge neural voices: free, no API key, and genuinely human in Arabic
   * (ar-AE-Fatima for the UAE) and English. Runs as a short-lived CLI call; ~1.4-2s for a
   * typical reply, with the macOS voice as the fallback if the service is unreachable.
   */
  private async synthesizeNeural(
    text: string,
    language: 'ar' | 'en',
  ): Promise<{ base64: string; mimetype: string } | null> {
    const dir = await mkdtemp(join(tmpdir(), 'drscent-tts-edge-'));
    try {
      const mp3 = join(dir, 'out.mp3');
      const ogg = join(dir, 'out.ogg');
      const voice = language === 'ar' ? this.config.ttsVoiceAr : this.config.ttsVoiceEn;
      await run(
        this.config.edgeTtsPython,
        ['-m', 'edge_tts', '--voice', voice, '--rate=+4%', '--text', text, '--write-media', mp3],
        // Measured: this free service usually answers in ~1.4s but occasionally stalls for
        // 20-30s. A voice reply that arrives after half a minute is worse than a plain text
        // reply, so cap it and let the caller fall back.
        9_000,
      );
      await this.finishVoiceNote(mp3, ogg);
      const bytes = await readFile(ogg);
      if (bytes.length < 1000) return null;
      return { base64: bytes.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
    } catch (err) {
      this.logger.error(`Neural TTS failed: ${err instanceof Error ? err.message : err}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Gemini-3.1 and the 2.x models already release the last syllable (measured: energy decays to
   * silence over ~300 ms), so the processing here stays light: a safety limiter so nothing ever
   * reaches full scale, 100 ms lead-in so the first phoneme is not clipped, and 250 ms of
   * silence so the note does not stop on the listener.
   */
  private async finishVoiceNote(
    input: string,
    out: string,
    inputArgs: string[] = [],
  ): Promise<void> {
    await run(
      'ffmpeg',
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        ...inputArgs, '-i', input,
        '-af', 'alimiter=limit=0.95:level=disabled,apad=pad_dur=0.25,adelay=100:all=1',
        '-c:a', 'libopus', '-b:a', '48k', '-ar', '48000', '-ac', '1', out,
      ],
      30_000,
    );
  }

  /** Built-in macOS voices: instant and offline, but robotic - the safety net. */
  private async synthesizeLocal(
    text: string,
    language: 'ar' | 'en',
  ): Promise<{ base64: string; mimetype: string } | null> {
    const dir = await mkdtemp(join(tmpdir(), 'drscent-tts-'));
    try {
      const aiff = join(dir, 'out.aiff');
      const ogg = join(dir, 'out.ogg');
      const voice = language === 'ar' ? 'Majed' : 'Samantha';
      await run('say', ['-v', voice, '-o', aiff, text], 30_000);
      await this.finishVoiceNote(aiff, ogg);
      const bytes = await readFile(ogg);
      return { base64: bytes.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
    } catch (err) {
      this.logger.error(`TTS failed: ${err instanceof Error ? err.message : err}`);
      return null;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Speech has no ellipsis: cutting at 600 characters mid-word makes the voice stop in the middle
 * of a syllable, which a listener hears as a fault, not as brevity. Prefer the last sentence
 * end inside the budget, then a clause break, then a word boundary.
 */
function truncateForSpeech(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(
    cut.lastIndexOf('. '), cut.lastIndexOf('؟ '), cut.lastIndexOf('! '),
    cut.lastIndexOf('.'), cut.lastIndexOf('؟'), cut.lastIndexOf('!'),
  );
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1).trim();
  const clause = Math.max(cut.lastIndexOf('، '), cut.lastIndexOf(', '), cut.lastIndexOf('; '));
  if (clause > max * 0.5) return cut.slice(0, clause + 1).trim();
  const space = cut.lastIndexOf(' ');
  return (space > 0 ? cut.slice(0, space) : cut).trim();
}

function extensionFor(mimetype: string): string {
  if (mimetype.includes('ogg')) return 'ogg';
  if (mimetype.includes('mpeg') || mimetype.includes('mp3')) return 'mp3';
  if (mimetype.includes('mp4')) return 'm4a';
  if (mimetype.includes('wav')) return 'wav';
  if (mimetype.includes('webp')) return 'webp';
  if (mimetype.includes('png')) return 'png';
  if (mimetype.includes('jpeg') || mimetype.includes('jpg')) return 'jpg';
  return 'bin';
}

function run(cmd: string, args: string[], timeoutMs?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill('SIGKILL');
          reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;
    child.stderr?.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${stderr.slice(0, 200)}`));
    });
  });
}
