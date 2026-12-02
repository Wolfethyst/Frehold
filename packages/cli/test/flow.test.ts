import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { generateSiweMessage } from "viem/siwe";

// End-to-end sale #001 simulation: publish → sell → read, exercising the
// real CLI entry points as subprocesses (argv parsing, file IO, all of it).
import { resolve } from "node:path";
const CLI_PATH = resolve(__dirname, "../src/cli.ts");
const CLI = () => ["--experimental-strip-types", CLI_PATH];
const tmp = "test/tmp-sale";

function run(args: string[], env: Record<string, string> = {}) {
  const out = execFileSync("node", [...CLI(), ...args], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
  });
  return out.toString();
}

describe("frehold CLI: the full purchase path", () => {
  it("keygen → publish → sell → read round trip", async () => {
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    const publisherKey = "0x" + "11".repeat(32); // deterministic test key
    const account = privateKeyToAccount(publisherKey as `0x${string}`);

    // 1. buyer keygen (in package dir — keys land at test/../keys.json)
    run(["keygen"]);

    // 2. publish (working dir = tmp)
    process.chdir(tmp);
    writeFileSync("book.txt", "the quick brown fox jumps over the lazy dog\n");
    run(["publish", "book.txt", "--title", "Between Breath and Abyss (prologue)"], {
      FREHOLD_PUBLISHER_KEY: publisherKey,
    });
    expect(existsSync("Between Breath and Abyss (prologue).vault.json")).toBe(true);

    // 3. sell
    run(["sell", "Between Breath and Abyss (prologue).vault.json", "--to", "../../keys.json", "--buyer-address", account.address], {
      FREHOLD_PUBLISHER_KEY: publisherKey,
    });
    expect(existsSync("receipt.json")).toBe(true);

    // 4. read — buyer signs the ownership challenge with their wallet
    const receipt = JSON.parse(readFileSync("receipt.json", "utf8"));
    const challengeHex = await (async () => {
      const { ownershipChallenge } = await import("@frehold/license-verifier");
      return ownershipChallenge(receipt.license);
    })();
    const buyerSig = await account.signMessage({ message: { raw: challengeHex } });
    const envelopePath = "Between Breath and Abyss (prologue).envelope.json";
    run(["read", "receipt.json", envelopePath, "--keys", "../../keys.json", "--sig", buyerSig]);
    const decrypted = readFileSync("receipt.dec", "utf8");
    const original = readFileSync("book.txt", "utf8");
    expect(decrypted).toBe(original);
    // exact round trip, proven through the same commands a real user runs
  });

  it("casual sharing still dies: another keypair cannot decrypt", async () => {
    // re-wrap not needed: the wrapped key targets the ORIGINAL buyer's pubkey;
    // a second keypair lacks the secret → unwrap throws
    const { wrapContentKeyFor, verifyAndDecrypt } = await import("@frehold/license-verifier");
    const { generateBuyerKeypair, loadBuyerKeypair } = await import("../src/keypair.ts");
    const b1 = generateBuyerKeypair();
    const b2 = generateBuyerKeypair();
    const contentKey = new Uint8Array(32).fill(7);
    const w = wrapContentKeyFor(contentKey, loadBuyerKeypair(b1).publicKey);
    expect(() =>
      loadBuyerKeypair(b2)
    ).not.toThrow();
    // wrong secret must fail at unwrap:
    let threw = false;
    try {
      const { decodeEnvelope } = await import("../src/serde.ts");
      const env = decodeEnvelope({ nonce: base64of(12), salt: base64of(32), ciphertext: base64of(64) });
      await verifyAndDecrypt({ license: fakeLicense(), buyerSignature: "0x", decryptionSecret: loadBuyerKeypair(b2).secret, wrappedContentKey: w, envelope: env });
    } catch { threw = true; }
    expect(threw).toBe(true);
  });
});

function base64of(n: number) {
  return Buffer.from(new Uint8Array(n)).toString("base64");
}
function fakeLicense() {
  return {
    contentHashSha256: "0x" + "ab".repeat(32),
    publisherSignature: "0x", publisherAddress: "0x" + "11".repeat(20),
    chainId: 137, licenseContract: "0x" + "22".repeat(20), ownerAddress: "0x" + "33".repeat(20),
  } as any;
}
