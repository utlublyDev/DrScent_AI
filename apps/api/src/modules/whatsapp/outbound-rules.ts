/**
 * Outbound pacing rules (compliance rule 4): per-contact + global caps, quiet hours and
 * pre-emptive throttling from WhatsApp's capping warnings.
 *
 * Pure functions - the Redis counters and DB reads live in OutboundGuardService.
 */

/** The hour of day (0-23) in the given IANA timezone, e.g. "Asia/Dubai". */
export function localHour(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  return Number.isFinite(hour) ? hour % 24 : 0;
}

/**
 * True when `date` falls in the quiet window [startHour, endHour) in the tenant's timezone.
 * A window that wraps midnight (23 -> 7) is supported; start === end disables it.
 */
export function isQuietHour(date: Date, timezone: string, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  const hour = localHour(date, timezone);
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour;
}

/**
 * Effective cap given WhatsApp's message-capping warnings. FIRST_WARNING/SECOND_WARNING
 * mean the account is approaching the quota, so the cap is lowered before it becomes CAPPED.
 */
export function throttledLimit(limit: number, warningLevel: string | null | undefined): number {
  switch (warningLevel) {
    case 'SECOND_WARNING':
      return Math.max(1, Math.floor(limit / 2));
    case 'FIRST_WARNING':
      return Math.max(1, Math.floor((limit * 3) / 4));
    default:
      return limit;
  }
}

/** Rolling window buckets used in Redis keys (global per minute, per contact per hour). */
export function minuteBucket(date: Date): number {
  return Math.floor(date.getTime() / 60_000);
}

export function hourBucket(date: Date): number {
  return Math.floor(date.getTime() / 3_600_000);
}
