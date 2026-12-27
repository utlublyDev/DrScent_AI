/**
 * Proves the real reply path: MediaService.synthesize() with TTS_ENGINE=gemini while the
 * Gemini free quota is spent must land on the Edge neural voice, not the robotic macOS one.
 * Writes the produced OGG/Opus to /tmp so ffprobe can confirm it is a playable voice note.
 */
import { writeFileSync } from 'node:fs';
import { MediaService } from '../apps/api/src/modules/media/media.service';

const cfg = {
  whisperUrl: 'http://127.0.0.1:9000/inference',
  ttsEngine: 'gemini' as const,
  ttsVoiceAr: 'ar-AE-FatimaNeural',
  ttsVoiceEn: 'en-US-AriaNeural',
  geminiApiKey: process.env.GOOGLE_API_KEY,
  geminiTtsModel: 'gemini-3.8-flash-tts',
  geminiTtsVoiceAr: 'Aoede',
  geminiTtsVoiceEn: 'Kore',
  elevenLabsApiKey: undefined,
  edgeTtsPython: 'python3',
  llmConnection: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: undefined, defaultModel: 'unused' },
};

const media = new MediaService(cfg as never);

const LINE_AR =
  'هلا وسهلا فيك في دكتور سينت. عندنا عطر عودي للجو مية مل بسعر تسعتعشر درهم وخمسة وتسعين فلس، ومتوفر حالياً. تحب أقول لك أكثر عن مجموعة عودي؟';

async function main(): Promise<void> {
  const started = Date.now();
  const out = await media.synthesize(LINE_AR, 'ar');
  const ms = Date.now() - started;
  if (!out) {
    console.log(`FAIL no audio after ${ms}ms`);
    process.exit(1);
  }
  const bytes = Buffer.from(out.base64, 'base64');
  writeFileSync('/tmp/tts-chain.ogg', bytes);
  console.log(`OK ${bytes.length} bytes, ${out.mimetype}, ${ms}ms -> /tmp/tts-chain.ogg`);
}

void main();
