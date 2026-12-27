/**
 * Money formatting for values that come out of the store.
 *
 * Medusa v2 returns monetary amounts in **major** units (`180.93` for QAR 180.93), not minor
 * units. Formatting the raw value is therefore correct, and dividing by 100 is a real bug: it
 * quoted a QAR 180.93 order to a customer as "QAR 1.81" (caught by the Phase 12 verification,
 * which was the first flow to show an order total end to end).
 *
 * Kept in `packages/shared` so the rule has exactly one implementation and a unit test, instead
 * of being re-derived in every call site that happens to touch money.
 */
export function formatMajorUnits(
  currency: string | null | undefined,
  amount: number | string | null | undefined,
): string {
  const value = Number(amount ?? 0);
  const safe = Number.isFinite(value) ? value : 0;
  return `${(currency ?? 'aed').toUpperCase()} ${safe.toFixed(2)}`;
}
