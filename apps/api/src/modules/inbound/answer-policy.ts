/**
 * May the AI answer the next inbound message of a thread in this status?
 *
 * Phase 16B - one rule for BOTH channels ("one brain, two channels"):
 *   NEW / AI_ACTIVE / WAITING_FOR_CUSTOMER  -> yes (the AI owns the turn)
 *   WAITING_FOR_HUMAN                        -> yes when NO human has actually written in
 *                                               the thread; a thread that was escalated by a
 *                                               false hand-off (old classifier, a tool outage,
 *                                               two repeated questions) and then abandoned
 *                                               must not silence the AI forever
 *   HUMAN_ACTIVE                             -> no, a human owns the conversation
 *   RESOLVED / CLOSED                        -> no, the thread is closed
 *
 * Before Phase 16B the web channel stayed silent on WAITING_FOR_HUMAN unconditionally while
 * WhatsApp already re-answered such threads - the same thread behaved differently on the two
 * channels, and 46 web threads sat parked in WAITING_FOR_HUMAN with no human message at all.
 */
export function mayAiAnswer(status: string, humanInThread: boolean): boolean {
  switch (status) {
    case 'NEW':
    case 'AI_ACTIVE':
    case 'WAITING_FOR_CUSTOMER':
      return true;
    case 'WAITING_FOR_HUMAN':
      return !humanInThread;
    default:
      return false;
  }
}
