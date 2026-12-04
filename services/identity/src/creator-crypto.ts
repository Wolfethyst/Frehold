// Crypto helpers for the creator flow: hashing, signature recovery, publish
// encryption. All real crypto delegated to the license-verifier package.
import { createHash } from "node:crypto";
import { encryptForPublish } from "./vendor/license-verifier/index.js";
import { recoverMessageAddress } from "viem";

export { encryptForPublish };

export function sha256Hex(data: Uint8Array): `0x${string}` {
  return ("0x" + createHash("sha256").update(data).digest("hex")) as `0x${string}`;
}

export async function recoverFromSig(message: `0x${string}`, sig: `0x${string}`) {
  try {
    return await recoverMessageAddress({ message: { raw: message }, signature: sig });
  } catch {
    // malformed/invalid signature -> recover to an impossible address so the
    // comparison fails cleanly (never throw into the route handler)
    return "0x0000000000000000000000000000000000000000";
  }
}

