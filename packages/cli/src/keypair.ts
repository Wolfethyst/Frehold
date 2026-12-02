/**
 * Buyer encryption keypair (X25519). The public key is handed to the
 * publisher at purchase; the secret stays on the buyer's machine and
 * NEVER travels. Loss of the secret = loss of future key wraps (existing
 * wrapped keys + receipts still decrypt — the vault/archive story).
 */
import { x25519 } from "@noble/curves/ed25519.js";

export interface BuyerKeypair {
  secretBase64: string;
  publicKeyBase64: string;
}

export function generateBuyerKeypair(): BuyerKeypair {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return {
    secretBase64: Buffer.from(secret).toString('base64'),
    publicKeyBase64: Buffer.from(x25519.getPublicKey(secret)).toString('base64'),
  };
}

export function loadBuyerKeypair(kp: BuyerKeypair) {
  return {
    secret: new Uint8Array(Buffer.from(kp.secretBase64, 'base64')),
    publicKey: new Uint8Array(Buffer.from(kp.publicKeyBase64, 'base64')),
  };
}
