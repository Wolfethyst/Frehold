import { describe, it, expect } from "vitest";
import {
  encryptForPublish,
  wrapContentKeyFor,
  decryptContentKey,
  verifyAndDecrypt,
  verifyPublisher,
  ownershipChallenge,
  verifyIntegrity,
} from "../src/index.js";
import type { LicenseRecord, OwnershipProof } from "../src/types.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// Deterministic test identities
const PUBLISHER_KEY = ("0x" + "11".repeat(32)) as `0x${string}`;
const BUYER_B_KEY = ("0x" + "33".repeat(32)) as `0x${string}`;

function x25519Keypair() {
  const sk = crypto.getRandomValues(new Uint8Array(32));
  return { sk, pk: x25519.getPublicKey(sk) };
}

const CH1 = "Chapter 1 of Between Breath and Abyss...";

function makeLicense(
  publisherAddress: `0x${string}`,
  ownerAddress: `0x${string}`,
  contentHash: `0x${string}`,
  sig: `0x${string}`
): LicenseRecord {
  return {
    contentHashSha256: contentHash,
    publisherSignature: sig,
    publisherAddress,
    chainId: 80002, // Polygon Amoy
    licenseContract: ("0x" + "aa".repeat(20)) as `0x${string}`,
    ownerAddress,
  };
}

describe("publish -> wrap -> unwrap round trip", () => {
  it("full round trip: publisher encrypts, buyer A decrypts locally", async () => {
    const plaintext = new TextEncoder().encode(CH1);
    const publisher = privateKeyToAccount(PUBLISHER_KEY);

    const { envelope, contentKey } = encryptForPublish(plaintext);
    const contentHash = toHex(sha256(plaintext));
    const publisherSig = await publisher.signMessage({ message: { raw: contentHash } });

    const buyer = x25519Keypair();
    const wrapped = wrapContentKeyFor(contentKey, buyer.pk);

    const buyerAcct = privateKeyToAccount(BUYER_B_KEY);
    const license = makeLicense(publisher.address, buyerAcct.address, contentHash, publisherSig);
    const buyerSig = await buyerAcct.signMessage({ message: { raw: ownershipChallenge(license) } });

    const proof: OwnershipProof = {
      license,
      buyerSignature: buyerSig,
      decryptionSecret: buyer.sk,
      wrappedContentKey: wrapped,
      envelope,
    };
    const out = await verifyAndDecrypt(proof);
    expect(new TextDecoder().decode(out)).toBe(CH1);
  });

  it("publisher signature verifies standalone; forgeries fail", async () => {
    const publisher = privateKeyToAccount(PUBLISHER_KEY);
    const contentHash = toHex(sha256(new TextEncoder().encode("sample")));
    const sig = await publisher.signMessage({ message: { raw: contentHash } });
    const license = makeLicense(publisher.address, publisher.address, contentHash, sig);
    expect(await verifyPublisher(license)).toBe(true);

    const forged = makeLicense(
      publisher.address,
      publisher.address,
      toHex(sha256(new TextEncoder().encode("other content"))),
      sig
    );
    expect(await verifyPublisher(forged)).toBe(false);
  });

  it("integrity check rejects plaintext that doesn't match the published hash", () => {
    const contentHash = toHex(sha256(new TextEncoder().encode("honest bytes")));
    const license = makeLicense(
      ("0x" + "11".repeat(20)) as `0x${string}`,
      ("0x" + "22".repeat(20)) as `0x${string}`,
      contentHash,
      ("0x" + "00".repeat(65)) as `0x${string}`
    );
    expect(verifyIntegrity(new TextEncoder().encode("evil bytes"), license)).toBe(false);
    expect(verifyIntegrity(new TextEncoder().encode("honest bytes"), license)).toBe(true);
  });

  it("casual sharing dies: buyer B cannot decrypt buyer A's wrapped key", () => {
    const { envelope, contentKey } = encryptForPublish(new TextEncoder().encode("secret pages"));

    const buyerA = x25519Keypair();
    const buyerB = x25519Keypair();
    const wrappedForA = wrapContentKeyFor(contentKey, buyerA.pk);

    expect(() => decryptContentKey(buyerB.sk, wrappedForA, envelope)).toThrow();

    const out = decryptContentKey(buyerA.sk, wrappedForA, envelope);
    expect(new TextDecoder().decode(out)).toBe("secret pages");
  });

  it("wrong wallet signature fails verification", async () => {
    const publisher = privateKeyToAccount(PUBLISHER_KEY);
    const { envelope, contentKey } = encryptForPublish(new TextEncoder().encode("x"));
    const contentHash = toHex(sha256(new TextEncoder().encode("x")));
    const publisherSig = await publisher.signMessage({ message: { raw: contentHash } });

    const buyer = x25519Keypair();
    const buyerAcct = privateKeyToAccount(BUYER_B_KEY);
    const license = makeLicense(publisher.address, buyerAcct.address, contentHash, publisherSig);

    const fakeLicense = makeLicense(publisher.address, buyerAcct.address, toHex(sha256(new TextEncoder().encode("other"))), publisherSig);
    const mismatchedSig = await buyerAcct.signMessage({ message: { raw: ownershipChallenge(fakeLicense) } });

    const proof: OwnershipProof = {
      license,
      buyerSignature: mismatchedSig,
      decryptionSecret: buyer.sk,
      wrappedContentKey: wrapContentKeyFor(contentKey, buyer.pk),
      envelope,
    };
    await expect(verifyAndDecrypt(proof)).rejects.toThrow("signature");
  });
});
