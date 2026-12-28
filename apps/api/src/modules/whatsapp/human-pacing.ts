/**
 * Human pacing for WhatsApp replies (compliance rule 4, WAHA processing order):
 *
 *   seen -> start typing -> wait an interval scaled to the reply length (+ randomness)
 *        -> stop typing -> send text
 *
 * The wait is what makes the "typing..." bubble believable and keeps consecutive replies
 * off a fixed machine cadence. It is deliberately bounded: a long answer should not hold
 * a customer for half a minute, and a one-word answer still needs a small pause.
 */

export interface TypingDelayOptions {
  /** Shortest pause before a reply is sent. */
  minMs: number;
  /** Longest pause, however long the reply is. */
  maxMs: number;
  /** Simulated typing speed; a longer reply takes longer to "type". */
  charsPerSecond: number;
  /** 0..1 - fraction of the delay randomly added or removed on every send. */
  jitter: number;
}

/**
 * Target time the "typing..." bubble should have been visible before the reply goes out.
 * `random` is injectable so tests are deterministic and production stays random.
 */
export function typingDelayMs(text: string, opts: TypingDelayOptions, random: () => number = Math.random): number {
  // Code points, not UTF-16 units: Arabic letters and emoji count as one character.
  const chars = [...(text ?? '')].length;
  const raw = (chars / Math.max(1, opts.charsPerSecond)) * 1000;
  const jitter = Math.min(1, Math.max(0, opts.jitter));
  const jittered = raw * (1 + (random() * 2 - 1) * jitter);
  const clamped = Math.min(opts.maxMs, Math.max(opts.minMs, jittered));
  return Math.round(clamped);
}

/**
 * How much longer to keep the bubble on, given composing (model/TTS) already took time.
 * Never negative: when composing ran longer than the target, the reply goes out at once.
 */
export function remainingTypingMs(targetMs: number, elapsedMs: number): number {
  return Math.max(0, Math.round(targetMs - Math.max(0, elapsedMs)));
}

/** Resolves after `ms` milliseconds (0 is a no-op). */
export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}
