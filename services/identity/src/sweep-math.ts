/**
 * Pure sweep math for the Frehold 30/20/50 fee split. Kept FREE of any
 * environment/io imports so it is unit-testable and reusable (the CLI
 * runner in scripts/split-fees.mts and any future ops tooling both
 * import from here).
 *
 * Invariant (tested): taxes + profit + retained == delta, always — no
 * micro-dollar ever vanishes or mints.
 */

export function computeSweep(
  balanceUnits: bigint,
  alreadySweptUnits: bigint,
  minDeltaUnits: bigint = 1_000_000n, // $1.00 — don't sweep dust
) {
  const delta = balanceUnits - alreadySweptUnits;
  if (delta < minDeltaUnits) return null;
  const taxes = (delta * 30n) / 100n;
  const profit = (delta * 50n) / 100n;
  return { delta, taxes, profit, retained: delta - taxes - profit };
}
