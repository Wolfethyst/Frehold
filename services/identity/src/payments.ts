/**
 * Lane 1 payments: direct USDC transfer on Polygon.
 *
 * Doctrine (STATUS.md "PAYMENTS ARCHITECTURE — SETTLED"):
 *  - Money never pools: buyer pays the creator's payout address directly
 *    (95%), the platform fee address (5%). Frehold touches no funds.
 *  - The service VERIFIES and RECORDS; it never holds.
 *  - Fee destination rotates via FREHOLD_OPERATOR_EVM_ADDRESS (Tangem-era
 *    swap = one .env change; already-paid intents keep their historical
 *    address in the ledger for honest books).
 *  - If no fee address is configured, 100% goes to the creator (0%
 *    interim, loud and documented — never silently skim).
 */
import { createPublicClient, http, fallback, parseUnits, formatUnits } from "viem";
import { polygon, polygonAmoy } from "viem/chains";

// USDC on Polygon mainnet (6 decimals) and Amoy test USDC-equivalent holder
// is set per-deployment via FREHOLD_USDC_ADDRESS (tests override).
export const DEFAULT_USDC_MAINNET = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" as const;

export const ERC20_TRANSFER_EVENT = {
  name: "Transfer",
  type: "event" as const,
  inputs: [
    { name: "from", type: "address", indexed: true },
    { name: "to", type: "address", indexed: true },
    { name: "value", type: "uint256", indexed: false },
  ],
} as const;

export function usdcAddress(chainId: number, envAddr?: string): `0x${string}` {
  if (envAddr) return envAddr as `0x${string}`;
  return DEFAULT_USDC_MAINNET as `0x${string}`; // tests pin via env on amoy-style chains
}

export function chainFor(chainId: number) {
  return chainId === 137 ? polygon : polygonAmoy;
}

// Public Polygon RPCs are flaky (polygon-rpc.com began 401ing anonymous reads,
// and single-provider endpoints rate-limit at exactly checkout time). Failover
// across a pool: viem's fallback() tries each in order and retries on error.
// Pool verified live 2026-12-07 from the deploy machine: publicnode (0.1s)
// and onfinality (0.3s) answered; llamarpc DNS-dead, 1rpc/blockpi/drpc 403.
const POLYGON_RPC_POOL = [
  "https://polygon-bor-rpc.publicnode.com",
  "https://polygon.api.onfinality.io/public",
];

export function rpcUrls(chainId: number): string[] {
  const env = process.env.FREHOLD_RPC_URL;
  if (env) return [env, ...POLYGON_RPC_POOL];
  return chainId === 137
    ? POLYGON_RPC_POOL
    : ["https://rpc-amoy.polygon.technology"];
}

export function publicClient(chainId: number) {
  return createPublicClient({
    transport: fallback(rpcUrls(chainId).map((u) => http(u, { timeout: 6_000, retryCount: 0 }))),
    chain: undefined as never, // chain arg unused with raw http; kept transport-only
  });
}

/**
 * Watch for a USDC Transfer of >= expectedAmount (in units, 6dp) from
 * `sender` to `recipient`, in a window of blocks starting at or after
 * `fromBlock`. Returns matching tx hash + value, or null.
 * Amount comparison is >= (not ==): if a buyer sends MORE than owed
 * (fat-finger or rounding up to spare change), the sale completes and
 * the ledger records the overpay honestly.
 */
export async function findTransfer(opts: {
  chainId: number;
  usdc: `0x${string}`;
  fromBlock: bigint;
  toBlock: bigint;
  sender: `0x${string}` | null;
  recipient: `0x${string}`;
  minAmountUnits: bigint;
}): Promise<{ txHash: `0x${string}`; valueUnits: bigint; from: `0x${string}` } | null> {
  const client = publicClient(opts.chainId);
  const logs = await client.getLogs({
    address: opts.usdc,
    event: ERC20_TRANSFER_EVENT,
    fromBlock: opts.fromBlock,
    toBlock: opts.toBlock,
    args: {
      ...(opts.sender ? { from: opts.sender } : {}),
      to: opts.recipient,
    } as any,
  });
  for (const log of logs) {
    const value = (log.args as any).value as bigint;
    if (value >= opts.minAmountUnits) {
      return {
        txHash: log.transactionHash as `0x${string}`,
        valueUnits: value,
        from: (log.args as any).from as `0x${string}`,
      };
    }
  }
  return null;
}

export const usdcUnits = (dollars: number) => parseUnits(dollars.toFixed(6).slice(0, 13), 6);
export const formatUsdc = (units: bigint) => formatUnits(units, 6);

/**
 * Compute the split for a purchase. feeDestination null => 100% creator
 * (0% interim). 5% is the HARD CEILING (encoded ambition: heading to 1%).
 */
export function splitFor(priceUsd: number, feeDestination: `0x${string}` | null) {
  const price = usdcUnits(priceUsd);
  if (!feeDestination) return { creator: price, fee: 0n, feeBps: 0 };
  const fee = (price * 500n) / 10_000n; // 500 basis points = 5% cap
  return { creator: price - fee, fee, feeBps: 500 };
}
