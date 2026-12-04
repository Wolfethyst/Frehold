/**
 * Frehold License Verifier
 *
 * Pure, local ownership verification. No network calls, no phone-home.
 * A player app embeds this, feeds it public chain data + the buyer's key
 * material, and gets a yes/no plus the decrypted content.
 *
 * Trust story: everything here is verifiable from public data. If the
 * Frehold company vanished today, this package (open source) plus the
 * chain plus Arweave is all a player needs.
 *
 * Crypto: viem (EIP-191 sigs, keccak) + @noble (X25519, ChaCha20-Poly1305,
 * HKDF, SHA-256). No hand-rolled primitives.
 *
 * Key ceremony, two layers:
 *   Layer 1 (per title): plaintext -(ChaCha20-Poly1305 under HKDF(contentKey, salt))-> ciphertext -> Arweave
 *   Layer 2 (per buyer): contentKey -(ChaCha20-Poly1305 under HKDF(ECDH(buyerPub, eph)))-> wrapped -> chain/vault
 *
 * The ciphertext is a single shared blob; only layer 2 differs per buyer.
 * That is what kills casual sharing without duplicating storage.
 */

import { verifyMessage, keccak256, toHex, stringToHex, concatHex, pad } from "viem";
import { x25519 } from "@noble/curves/ed25519.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { LicenseRecord, ContentEnvelope, WrappedKey, OwnershipProof } from "./types.js";

const HKDF_INFO = stringToHex("frehold:content-key:v1");
const CHALLENGE_DOMAIN = "frehold:ownership:v1:";

// ------------------------------------------------------------------
// Verification steps — each pure, each independently testable
// ------------------------------------------------------------------

/** Step 1: buyer owns the license — signature over a domain-separated
 *  challenge binding (content, chain, contract, owner). Any wallet works. */
export async function verifyBuyer(p: OwnershipProof): Promise<boolean> {
  return verifyMessage({
    address: p.license.ownerAddress,
    message: { raw: ownershipChallenge(p.license) },
    signature: p.buyerSignature,
  });
}

/** Step 2: publisher bound themselves to this content at publish time
 *  (the infringement-attribution hook). */
export async function verifyPublisher(license: LicenseRecord): Promise<boolean> {
  return verifyMessage({
    address: license.publisherAddress,
    message: { raw: license.contentHashSha256 },
    signature: license.publisherSignature,
  });
}

/** Step 3: integrity — sha-256 of decrypted plaintext equals the published
 *  contentHash. Holds even if the ciphertext came from an arbitrary mirror. */
export function verifyIntegrity(plaintext: Uint8Array, license: LicenseRecord): boolean {
  const digest = toHex(sha256(plaintext));
  return digest.toLowerCase() === license.contentHashSha256.toLowerCase();
}

/** Step 4: the only entry point a player app needs. Throws on any failed
 *  step; never returns partial results. Buyer secret NEVER leaves the client. */
export async function verifyAndDecrypt(p: OwnershipProof): Promise<Uint8Array> {
  if (!(await verifyBuyer(p))) throw new Error("buyer signature invalid");
  if (!(await verifyPublisher(p.license))) throw new Error("publisher signature invalid");
  const plaintext = decryptContentKey(p.decryptionSecret, p.wrappedContentKey, p.envelope);
  if (!verifyIntegrity(plaintext, p.license)) {
    throw new Error("integrity check failed — ciphertext does not match licensed content");
  }
  return plaintext;
}

// ------------------------------------------------------------------
// Key ceremony — used by BOTH the publishing flow and the player flow,
// so the round-trip is provably symmetric.
// ------------------------------------------------------------------

/** Publisher side: encrypt plaintext, producing the Arweave envelope. */
export function encryptForPublish(
  plaintext: Uint8Array,
  contentKeySeed?: Uint8Array
): { envelope: Omit<ContentEnvelope, "arweaveTxId">; contentKey: Uint8Array } {
  const contentKey = contentKeySeed ?? crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const symKey = envelopeKey(contentKey, salt);
  const ciphertext = chacha20poly1305(symKey, nonce).encrypt(plaintext);
  return { envelope: { nonce, salt, ciphertext }, contentKey };
}

/** Publisher side: wrap the content key to ONE buyer. Repeat per buyer. */
export function wrapContentKeyFor(
  contentKey: Uint8Array,
  buyerEncryptionPublicKey: Uint8Array
): WrappedKey {
  const ephSecret = crypto.getRandomValues(new Uint8Array(32));
  const shared = x25519.getSharedSecret(ephSecret, buyerEncryptionPublicKey);
  const wrapKey = hkdf(sha256, shared, new Uint8Array(32), toBytes(HKDF_INFO), 32);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = chacha20poly1305(wrapKey, nonce).encrypt(contentKey);
  return { ephemeralPublicKey: x25519.getPublicKey(ephSecret), nonce, wrapped };
}

/** Buyer side: unwrap with the client-held X25519 secret, then decrypt. */
export function decryptContentKey(
  buyerEncryptionSecret: Uint8Array,
  wrapped: WrappedKey,
  envelope: Omit<ContentEnvelope, "arweaveTxId">
): Uint8Array {
  const shared = x25519.getSharedSecret(buyerEncryptionSecret, wrapped.ephemeralPublicKey);
  const wrapKey = hkdf(sha256, shared, new Uint8Array(32), toBytes(HKDF_INFO), 32);
  const contentKey = chacha20poly1305(wrapKey, wrapped.nonce).decrypt(wrapped.wrapped);
  const symKey = envelopeKey(contentKey, envelope.salt);
  return chacha20poly1305(symKey, envelope.nonce).decrypt(envelope.ciphertext);
}

// ------------------------------------------------------------------
// Challenge construction
// ------------------------------------------------------------------

/** Domain-separated keccak challenge over (content, chain, contract, owner). */
export function ownershipChallenge(license: LicenseRecord): `0x${string}` {
  return keccak256(
    concatHex([
      stringToHex(CHALLENGE_DOMAIN),
      license.contentHashSha256,
      pad(toHex(license.chainId), { size: 32 }),
      license.licenseContract,
      license.ownerAddress,
    ])
  );
}

// ------------------------------------------------------------------
// internals
// ------------------------------------------------------------------

function envelopeKey(contentKey: Uint8Array, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, contentKey, salt, toBytes(HKDF_INFO), 32);
}

function toBytes(hex: `0x${string}`): Uint8Array {
  return new Uint8Array(
    (hex.slice(2).match(/.{2}/g) ?? []).map((b) => parseInt(b, 16))
  );
}
