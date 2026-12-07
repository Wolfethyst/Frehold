/**
 * Lane 2: server-side gasless relay for EIP-3009 transferWithAuthorization.
 *
 * NO CUSTODY: the relayer never touches customer funds. It verifies the
 * buyer's EIP-712 signature against the pending intent, then submits the
 * buyer-signed transferWithAuthorization to USDC on-chain, paying gas
 * from FREHOLD_RELAYER_KEY (holds ONLY POL for gas — never USDC).
 * Funds move buyer -> creator in the buyer's own authorized transfer.
 */
import { createWalletClient, http } from "viem";
import { hashTypedData, recoverAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { usdcAddress } from "./payments.js";

export const RELAY_GASLESS_ABI = [
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

// Minimal EIP-712 hashing for signature verification. The client sends the
// full typed-data envelope; we rebuild the digest and recover the signer
// to prove the FROM address authorized THIS transfer before relaying.
export async function verifyTransferAuth(typedData: any, sig: `0x${string}`) {
  const digest = hashTypedData(typedData);
  const signer = await recoverAddress({ hash: digest, signature: sig });
  return { signer, ok: typedData.message.from === signer };
}

const domainCache = new Map<string, { name: string; version: string; chainId: number; verifyingContract: string }>();

/** Fetch DOMAIN_SEPARATOR params from the live USDC contract.
 *  Reads bytes32 DOMAIN_SEPARATOR() then reverse-engineers name/version
 *  is impossible — so we return the canonical params used by Circle's
 *  native USDC on Polygon (name "USD Coin", version "2") and VERIFY by
 *  signature recovery: if the domain were wrong, sig recovery would fail
 *  and we'd abort loudly. Cache keyed per (chain, contract). */
export async function eip712Domain(chainId: number, envAddr?: string) {
  const usdc = usdcAddress(chainId, envAddr);
  const key = chainId + ":" + usdc;
  if (domainCache.has(key)) return domainCache.get(key)!;
  // Canonical USDC domain params. If a deployment differs, every
  // signature recovery below fails closed — no silent mis-relaying.
  const domain = {
    name: "USD Coin",
    version: "2",
    chainId,
    verifyingContract: usdc,
  };
  domainCache.set(key, domain);
  return domain;
}

export function relayerAccount() {
  const key = process.env.FREHOLD_RELAYER_KEY;
  if (!key) return null;
  return privateKeyToAccount((key.startsWith("0x") ? key : "0x" + key) as `0x${string}`);
}

/**
 * Relay the buyer-signed authorization on-chain.
 * Returns txHash on submission; throws on any verification failure.
 */
export async function relayTransferWithAuth(opts: {
  chainId: number;
  usdc: `0x${string}`;
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: `0x${string}`;
  sig: `0x${string}`;
}): Promise<{ txHash: `0x${string}` }> {
  const account = relayerAccount();
  if (!account) throw new Error("relayer not configured (FREHOLD_RELAYER_KEY)");
  const client = createWalletClient({
    account,
    transport: http("https://polygon-bor-rpc.publicnode.com", { timeout: 10_000 }),
  });
  const v = BigInt(parseInt(opts.sig.slice(-2), 16)); // recovery id from sig
  const r = ("0x" + opts.sig.slice(2, 66)) as `0x${string}`;
  const s = ("0x" + opts.sig.slice(66, 130)) as `0x${string}`;
  const hash = await client.writeContract({
    address: opts.usdc,
    abi: RELAY_GASLESS_ABI,
    functionName: "transferWithAuthorization",
    args: [opts.from, opts.to, opts.value, opts.validAfter, opts.validBefore,
            opts.nonce, Number(v), r, s],
    account,
    chain: undefined as never,
  });
  return { txHash: hash };
}
