// Shared types for the Frehold license-verifier package.

/** A license as recorded on-chain (queried by the app, passed in as data). */
export interface LicenseRecord {
  /** sha-256 of plaintext, as hex */
  contentHashSha256: `0x${string}`;
  /** publisher's personal_sign signature over contentHashSha256 */
  publisherSignature: `0x${string}`;
  /** publisher address that must have signed */
  publisherAddress: `0x${string}`;
  /** chain id this record lives on */
  chainId: number;
  /** license contract address */
  licenseContract: `0x${string}`;
  /** the buyer authorized for this license */
  ownerAddress: `0x${string}`;
}

/** Encrypted blob envelope — how files are packaged for Arweave. */
export interface ContentEnvelope {
  /** Arweave transaction id of the ciphertext (filled after upload) */
  arweaveTxId?: string;
  /** 12-byte ChaCha20-Poly1305 nonce */
  nonce: Uint8Array;
  /** 32-byte HKDF salt */
  salt: Uint8Array;
  /** AEAD ciphertext (includes 16-byte Poly1305 tag) */
  ciphertext: Uint8Array;
}

/** Per-buyer wrapping of the content key. */
export interface WrappedKey {
  /** ephemeral X25519 pubkey used in this wrap */
  ephemeralPublicKey: Uint8Array;
  /** 12-byte nonce */
  nonce: Uint8Array;
  /** wrapped content key (AEAD) */
  wrapped: Uint8Array;
}

/** Everything the player assembles to prove ownership and decrypt. */
export interface OwnershipProof {
  license: LicenseRecord;
  /** buyer's personal_sign signature over ownershipChallenge(license) */
  buyerSignature: `0x${string}`;
  /** buyer's X25519 secret (client-held; never transmitted) */
  decryptionSecret: Uint8Array;
  /** this buyer's wrapped content key, from the chain/vault record */
  wrappedContentKey: WrappedKey;
  /** the Arweave envelope fetched from the weave or any mirror */
  envelope: Omit<ContentEnvelope, "arweaveTxId">;
}
