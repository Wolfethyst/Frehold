#!/usr/bin/env node
/**
 * split-fees.mts — Frehold fee sweep: 30% taxes / 20% stays (expenses) / 50% profit.
 *
 * Architecture (locked 2026-12-09):
 *   SOURCE  = FREHOLD_FEE_ADDRESS — the expenses wallet, which is the same
 *             hot key as the publisher wallet (0x5400…42D). Buyer fees land
 *             here directly from purchase intents; the 20% expenses share
 *             simply STAYS in place. This also collapsed the planned POL
 *             keeper job: the gas/deploys wallet IS the expenses wallet, so
 *             there is no second wallet to auto-refill.
 *   KEY     = FREHOLD_PUBLISHER_KEY — the hot key that can sign for SOURCE.
 *   TARGETS = FREHOLD_TAXES_ADDRESS   (30% — Tangem 2-card set, display-only)
 *             FREHOLD_PERSONAL_ADDRESS (50% — Tangem, display-only)
 *
 * Delta-based: the ledger records cumulative swept units. Each run sweeps
 * only (currentBalance − cumulativeSwept), so repeat runs never double-move
 * and income that arrives mid-cycle simply joins the next sweep.
 *
 * DRY RUN BY DEFAULT — prints the plan, moves nothing. Pass --execute to
 * actually send. First real run should follow a reviewed dry run (habit that
 * predates this script: money moves get a rehearsal).
 *
 * Baseline caveat: the FIRST run treats the source wallet's ENTIRE Polygon
 * USDC balance as unswept income. If any of that balance is not fee income,
 * seed the ledger's cumulativeSweptUnits before the first --execute run.
 */
import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// ---------- pure math (unit-tested in test/split-fees.test.ts) ----------
export function computeSweep(
  balanceUnits: bigint,
  alreadySweptUnits: bigint,
  minDeltaUnits: bigint = 1_000_000n, // $1.00 — don't sweep dust
) {
  // RETENTION-FLOOR OPTION (encoded for when revenue justifies it): keep a
  // minimum buffer in the expenses wallet to absorb payment-error make-rights
  // (terms: "if a purchase fails or double-charges, we make it right" — the
  // duplicate lands 95% with the creator, unrecoverable, so honoring it costs
  // the platform the make-good). Implementation when needed: before sweeping,
  // subtract a RETAIN_FLOOR_UNITS constant from the sweepable delta so the
  // expenses wallet never drains below the floor. Not active at current
  // revenue — the 20% retained share IS the buffer until volume says otherwise.
  const delta = balanceUnits - alreadySweptUnits;
  if (delta < minDeltaUnits) return null;
  const taxes = (delta * 30n) / 100n;
  const profit = (delta * 50n) / 100n;
  return { delta, taxes, profit, retained: delta - taxes - profit };
}

// ---------- env ----------
const env = process.env;
const SOURCE = env.FREHOLD_FEE_ADDRESS ?? "";
const TAXES = env.FREHOLD_TAXES_ADDRESS ?? "";
const PERSONAL = env.FREHOLD_PERSONAL_ADDRESS ?? "";
const KEY = env.FREHOLD_PUBLISHER_KEY ?? "";
const RPC = "https://polygon-bor-rpc.publicnode.com";
const USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as const;
const LEDGER_PATH =
  env.FREHOLD_SPLIT_LEDGER ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "services", "identity", "data", "split-ledger.json");

const EXECUTE = process.argv.includes("--execute");

type Ledger = { cumulativeSweptUnits: string; runs: Array<Record<string, string>> };

function die(msg: string): never {
  console.error("✖ " + msg);
  process.exit(1);
}

function loadLedger(): Ledger {
  if (!existsSync(LEDGER_PATH)) return { cumulativeSweptUnits: "0", runs: [] };
  try { return JSON.parse(readFileSync(LEDGER_PATH, "utf8")); } catch { return { cumulativeSweptUnits: "0", runs: [] }; }
}

async function main() {
  if (!SOURCE) die("FREHOLD_FEE_ADDRESS (source/expenses wallet) not set.");
  if (!TAXES) die("FREHOLD_TAXES_ADDRESS (30% destination) not set.");
  if (!PERSONAL) die("FREHOLD_PERSONAL_ADDRESS (50% destination) not set.");
  if (!KEY) die("FREHOLD_PUBLISHER_KEY (sweep signing key) not set.");
  if (SOURCE.toLowerCase() === TAXES.toLowerCase() || SOURCE.toLowerCase() === PERSONAL.toLowerCase() ||
      TAXES.toLowerCase() === PERSONAL.toLowerCase()) die("source and destinations must be distinct wallets.");

  const pc = createPublicClient({ chain: polygon, transport: http(RPC) });
  const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address to, uint256 amount) returns (bool)"]);

  const balance = (await pc.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [SOURCE as `0x${string}`] })) as bigint;
  const ledger = loadLedger();
  const swept = BigInt(ledger.cumulativeSweptUnits);
  const plan = computeSweep(balance, swept);

  const usd = (u: bigint) => "$" + (Number(u) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  console.log(`Source (expenses/fee wallet): ${SOURCE}`);
  console.log(`Polygon USDC balance:  ${usd(balance)}  (cumulative already swept: ${usd(swept)})`);

  // gas sanity for --execute
  const pol = await pc.getBalance({ address: SOURCE as `0x${string}` });
  console.log(`Source POL (gas):      ${(Number(pol) / 1e18).toFixed(4)}`);
  if (EXECUTE && pol === 0n) die("source wallet has no POL for gas — fund it first.");

  if (!plan) {
    console.log("\nNothing to sweep: unswept income below the $1.00 minimum. Exiting.");
    return;
  }

  console.log(`\nSWEEP PLAN (30/20/50 — 20% stays in expenses by design):`);
  console.log(`  Delta (new income):  ${usd(plan.delta)}`);
  console.log(`  → Taxes (30%):       ${usd(plan.taxes)}  → ${TAXES}`);
  console.log(`  → Profit (50%):       ${usd(plan.profit)} → ${PERSONAL}`);
  console.log(`  Retained (20%+dust):  ${usd(plan.retained)} (stays in expenses wallet)`);

  if (ledger.runs.length === 0) {
    console.log("\n⚠ BASELINE WARNING: this would be the FIRST run — the entire balance");
    console.log("  above the swept baseline is treated as income. If any of it isn't fee");
    console.log("  income, seed cumulativeSweptUnits in " + LEDGER_PATH + " before executing.");
  }

  if (!EXECUTE) {
    console.log("\nDRY RUN — no funds moved. Re-run with --execute to send.");
    return;
  }

  const account = privateKeyToAccount((KEY.startsWith("0x") ? KEY : "0x" + KEY) as `0x${string}`);
  const wallet = createWalletClient({ account, chain: polygon, transport: http(RPC) });

  console.log("\nExecuting: taxes leg…");
  const taxTx = await wallet.writeContract({ address: USDC, abi: erc20, functionName: "transfer", args: [TAXES as `0x${string}`, plan.taxes], account });
  await pc.waitForTransactionReceipt({ hash: taxTx });
  console.log("  ✓", taxTx);

  console.log("Executing: profit leg…");
  const profTx = await wallet.writeContract({ address: USDC, abi: erc20, functionName: "transfer", args: [PERSONAL as `0x${string}`, plan.profit], account });
  await pc.waitForTransactionReceipt({ hash: profTx });
  console.log("  ✓", profTx);

  ledger.cumulativeSweptUnits = (swept + plan.delta).toString();
  ledger.runs.push({
    at: new Date().toISOString(),
    deltaUnits: plan.delta.toString(),
    taxesUnits: plan.taxes.toString(),
    profitUnits: plan.profit.toString(),
    retainedUnits: plan.retained.toString(),
    taxTx, profitTx,
  });
  mkdirSync(dirname(LEDGER_PATH), { recursive: true });
  writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2));
  console.log("\n✅ Sweep complete. Ledger updated: " + LEDGER_PATH);
}

if (process.argv[1] && process.argv[1].endsWith("split-fees.mts")) {
  main().catch((e) => die(String(e?.message ?? e)));
}
