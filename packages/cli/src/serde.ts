/** JSON (de)serialization for envelopes, wrapped keys, and receipts.
 *  Binary fields become base64; everything is plain JSON, versioned,
 *  and human-auditable. Receipts are the buyer's permanent possession. */
import { sha256 } from "@noble/hashes/sha2.js";
import { toHex } from "viem";
import type { ContentEnvelope, WrappedKey } from "@frehold/license-verifier";
import type * as verifier from "@frehold/license-verifier";

export function encodeEnvelope(env: Omit<ContentEnvelope, "arweaveTxId">) {
  return { v: 1, nonce: Buffer.from(env.nonce).toString('base64'), salt: Buffer.from(env.salt).toString('base64'), ciphertext: Buffer.from(env.ciphertext).toString('base64') };
}
export function decodeEnvelope(j: any): Omit<ContentEnvelope, "arweaveTxId"> {
  return { nonce: new Uint8Array(Buffer.from(j.nonce, 'base64')), salt: new Uint8Array(Buffer.from(j.salt, 'base64')), ciphertext: new Uint8Array(Buffer.from(j.ciphertext, 'base64')) };
}
export function encodeWrapped(w: WrappedKey) {
  return { ephemeralPublicKey: Buffer.from(w.ephemeralPublicKey).toString('base64'), nonce: Buffer.from(w.nonce).toString('base64'), wrapped: Buffer.from(w.wrapped).toString('base64') };
}
export function decodeWrapped(j: any): WrappedKey {
  return { ephemeralPublicKey: new Uint8Array(Buffer.from(j.ephemeralPublicKey, 'base64')), nonce: new Uint8Array(Buffer.from(j.nonce, 'base64')), wrapped: new Uint8Array(Buffer.from(j.wrapped, 'base64')) };
}

/** A purchase receipt — everything the buyer needs, forever, offline. */
export interface Receipt {
  v: 1;
  title: string;
  license: {
    contentHashSha256: `0x${string}`;
    publisherSignature: `0x${string}`;
    publisherAddress: `0x${string}`;
    chainId: number;
    licenseContract: `0x${string}`;
    ownerAddress: `0x${string}`;
  };
  arweaveTxId?: string;
  mirrors?: string[];
  wrappedContentKey: ReturnType<typeof encodeWrapped>;
}

export function makeReceipt(title: string, license: verifier.LicenseRecord, wrapped: WrappedKey, arweaveTxId?: string): Receipt {
  return { v: 1, title, license, arweaveTxId, wrappedContentKey: encodeWrapped(wrapped) };
}

export function contentHashOf(data: Uint8Array): `0x${string}` {
  return toHex(sha256(data));
}
