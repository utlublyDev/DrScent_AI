/**
 * WhatsApp account-restriction errors (WAHA docs: Reachout Timelock / Message Capping).
 *
 * - 463 (reachout timelock): sending to NEW contacts fails while the session stays
 *   WORKING. The restriction lifts on its own at `timeEnforcementEnds`.
 * - 475 (message capping): the per-cycle new-contact quota is used up. It resets at
 *   `cycleEnd`; restarting/logging out/re-pairing does NOT reset it.
 * - FIRST_WARNING / SECOND_WARNING: the capping status is approaching CAPPED - throttle
 *   before the quota runs out.
 *
 * None of these is a reason to restart, logout or re-pair the session.
 */

export type WhatsAppRestrictionCode = 'TIMELOCK_463' | 'CAPPING_475' | 'ACCOUNT_WARNING';

/** Classifies a provider error message/body. Returns null for ordinary failures. */
export function classifyWhatsAppRestriction(message: string | null | undefined): WhatsAppRestrictionCode | null {
  const text = message ?? '';
  if (!text) return null;

  // 463 - reachout timelock (WhatsApp: NackCallerReachoutTimelocked, "server returned error 463").
  if (/\b463\b/.test(text) || /reach\s*-?\s*out\s*timelock|reachouttimelock|timelock/i.test(text)) {
    return 'TIMELOCK_463';
  }

  // Approaching the cap: WhatsApp's own warning levels (checked BEFORE the capping
  // keyword so "cappingStatus: FIRST_WARNING" is a warning, not an outright cap).
  if (/FIRST_WARNING|SECOND_WARNING/i.test(text)) return 'ACCOUNT_WARNING';

  // 475 - message capping ("server returned error 475", "messageCapping", "CAPPED").
  if (/\b475\b/.test(text) || /message\s*capping|messagecapping|messaging\s*cap/i.test(text) || /\bCAPPED\b/.test(text)) {
    return 'CAPPING_475';
  }

  return null;
}

export function isRestrictionCode(value: string | null | undefined): value is WhatsAppRestrictionCode {
  return value === 'TIMELOCK_463' || value === 'CAPPING_475' || value === 'ACCOUNT_WARNING';
}
