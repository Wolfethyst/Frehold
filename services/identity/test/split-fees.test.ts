import { describe, it, expect } from "vitest";
import { computeSweep } from "../../scripts/split-fees.mts";

// Sweep math tests: the money-critical invariant is that taxes + profit +
// retained == delta, and that repeat runs can never double-move.
describe("split-fees sweep math", () => {
  it("computes 30/20/50 on a clean delta", () => {
    // $100.00 of new income
    const r = computeSweep(100_000_000n, 0n)!;
    expect(r.delta).toBe(100_000_000n);
    expect(r.taxes).toBe(30_000_000n);
    expect(r.profit).toBe(50_000_000n);
    expect(r.retained).toBe(20_000_000n);
    // conservation: every micro-dollar accounted for
    expect(r.taxes + r.profit + r.retained).toBe(r.delta);
  });

  it("sweeps only the delta — previously swept income is not re-swept", () => {
    // balance grew from $40 to $60: sweep only the new $20
    const r = computeSweep(60_000_000n, 40_000_000n)!;
    expect(r.delta).toBe(20_000_000n);
    expect(r.taxes).toBe(6_000_000n);
    expect(r.profit).toBe(10_000_000n);
    expect(r.retained).toBe(4_000_000n);
  });

  it("rejects deltas below the $1.00 minimum", () => {
    expect(computeSweep(999_999n, 0n)).toBeNull();
    expect(computeSweep(1_000_000n, 0n)).not.toBeNull(); // exactly $1 sweeps
  });

  it("returns null when nothing new arrived (balance == swept)", () => {
    expect(computeSweep(50_000_000n, 50_000_000n)).toBeNull();
  });

  it("handles non-round amounts without losing microdollars", () => {
    // $13.37 income — division dust stays in retention, nothing vanishes
    const r = computeSweep(13_370_000n, 0n)!;
    expect(r.taxes).toBe(4_011_000n);
    expect(r.profit).toBe(6_685_000n);
    expect(r.retained).toBe(2_674_000n);
    expect(r.taxes + r.profit + r.retained).toBe(13_370_000n);
  });

  it("conserves on amounts that don't divide evenly by 100", () => {
    for (const bal of [1n, 3n, 7n, 101n, 999_983n, 123_456_789n]) {
      const r = computeSweep(bal * 10n, 0n);
      if (r) expect(r.taxes + r.profit + r.retained).toBe(r.delta);
    }
  });
});
