#!/usr/bin/env node
/**
 * frehold CLI — the Phase 1 purchase path, no storefront required.
 *
 *   frehold keygen                     — create buyer keypair → keys.json
 *   frehold publish <file> [--title]   — encrypt → envelope + vault draft
 *   frehold sell --to <pubkeyfile>     — wrap key for a buyer → receipt.json
 *   frehold read <receipt> <envelope>  — verify + decrypt → plaintext
 *
 * Philosophy: every command is a thin, offline, inspectable wrapper over
 * @frehold/license-verifier. No network, no accounts, no phone-home.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { generateBuyerKeypair, loadBuyerKeypair } from "./keypair.ts";
import { encodeEnvelope, decodeEnvelope, decodeWrapped, makeReceipt, contentHashOf } from "./serde.ts";
import {
  encryptForPublish, wrapContentKeyFor, verifyAndDecrypt, ownershipChallenge,
} from "@frehold/license-verifier";
import type { LicenseRecord, WrappedKey } from "@frehold/license-verifier";
import { createPrivateKey } from "node:crypto";

function die(msg: string): never {
  console.error(`frehold: ${msg}`);
  process.exit(1);
}

// --- publisher key resolution: FREHOLD_PUBLISHER_KEY env (burner ok; this is
// --- the publisher signing identity, distinct from treasury/identity wallets)
function publisherAccount() {
  const pk = process.env.FREHOLD_PUBLISHER_KEY as `0x${string}` | undefined;
  if (!pk) die("set FREHOLD_PUBLISHER_KEY=0x… (publisher signing key) first");
  return privateKeyToAccount(pk);
}

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "keygen") {
  const kp = generateBuyerKeypair();
  writeFileSync("keys.json", JSON.stringify(kp, null, 2));
  console.log("Buyer keypair written to keys.json");
  console.log("Public key (hand this to publishers):", kp.publicKeyBase64);
  console.log("KEEP keys.json PRIVATE. If lost, future purchases can't be wrapped to you.");
  process.exit(0);
}

if (cmd === "publish") {
  const file = rest[0] ?? die("usage: frehold publish <file> [--title NAME]");
  if (!existsSync(file)) die(`no such file: ${file}`);
  const titleIdx = rest.indexOf("--title");
  const title = titleIdx >= 0 ? rest[titleIdx + 1] : file;
  const plaintext = new Uint8Array(readFileSync(file));
  const { envelope, contentKey } = encryptForPublish(plaintext);
  const license: LicenseRecord = {
    contentHashSha256: contentHashOf(plaintext),
    publisherSignature: "0x", // filled below
    publisherAddress: publisherAccount().address,
    chainId: Number(process.env.FREHOLD_CHAIN_ID ?? 137),
    licenseContract: (process.env.FREHOLD_LICENSE_CONTRACT ?? "0x0000000000000000000000000000000000000000") as `0x${string}`,
    ownerAddress: "0x0000000000000000000000000000000000000000", // filled per sale
  };
  license.publisherSignature = await publisherAccount().signMessage({ message: { raw: license.contentHashSha256 } });
  // vault: the publisher's private archive of contentKey + license draft
  writeFileSync(`${title}.vault.json`, JSON.stringify({
    v: 1, title, license, contentKeyBase64: Buffer.from(contentKey).toString("base64"),
    envelope: encodeEnvelope(envelope),
  }, null, 2));
  writeFileSync(`${title}.envelope.json`, JSON.stringify(encodeEnvelope(envelope), null, 2));
  console.log(`Published "${title}"`);
  console.log(`  contentHash: ${license.contentHashSha256}`);
  console.log(`  envelope:    ${title}.envelope.json  (→ Arweave)`);
  console.log(`  vault:       ${title}.vault.json     (PRIVATE — contains content key)`);
  process.exit(0);
}

if (cmd === "sell") {
  // proper argv parsing: flags consume their next arg; first bare arg = vault
  const args: Record<string, string> = {};
  let vault: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith("--")) { args[rest[i].slice(2)] = rest[++i] ?? ""; }
    else if (vault === undefined) { vault = rest[i]; }
  }
  const vaultPath = vault ?? die("usage: frehold sell <vault.json> --to <buyer-keys.json> [--out receipt.json]");
  const toPath = args.to as string | undefined;
  const outPath = (args.out as string) ?? "receipt.json";
  if (!toPath) die("--to <buyer-keys.json> required");
  const vaultData = JSON.parse(readFileSync(vaultPath, "utf8"));
  const buyer = JSON.parse(readFileSync(toPath, "utf8"));
  if (buyer.publicKeyBase64 === undefined) die("buyer keys file missing publicKeyBase64");
  const license: LicenseRecord = { ...vaultData.license };
  license.ownerAddress = (args["buyer-address"] as `0x${string}`) ?? die("--buyer-address 0x… required (the wallet that owns the license)");
  const wrapped = wrapContentKeyFor(Buffer.from(vaultData.contentKeyBase64, "base64"), Buffer.from(buyer.publicKeyBase64, "base64"));
  const receipt = makeReceipt(vaultData.title, license, wrapped);
  writeFileSync(outPath, JSON.stringify(receipt, null, 2));
  console.log(`Receipt written: ${outPath}`);
  console.log(`  buyer:  ${license.ownerAddress}`);
  console.log(`  title:  ${vaultData.title}`);
  console.log("Hand the receipt (+ envelope/arweave pointer) to the buyer. This is their permanent copy.");
  process.exit(0);
}

if (cmd === "read") {
  const [receiptPath, envelopePath, outArgIdx] = rest;
  const outIdx = rest.indexOf("--out");
  const out = outIdx >= 0 ? rest[outIdx + 1] : `${receiptPath.replace(/\.json$/, "")}.dec`;
  if (!receiptPath || !envelopePath) die("usage: frehold read <receipt.json> <envelope.json> [--keys keys.json] [--out FILE]");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  const envelopeJson = JSON.parse(readFileSync(envelopePath, "utf8"));
  const keysIdx = rest.indexOf("--keys");
  const keysPath = keysIdx >= 0 ? rest[keysIdx + 1] : "keys.json";
  if (!existsSync(keysPath)) die(`buyer keys not found: ${keysPath} (frehold keygen)`);
  const kp = loadBuyerKeypair(JSON.parse(readFileSync(keysPath, "utf8")));
  const sigIdx = rest.indexOf("--sig");
  if (sigIdx < 0) die("--sig <hex> required: personal_sign over the ownership challenge (your wallet proves it is you)");
  const plaintext = await verifyAndDecrypt({
    license: receipt.license,
    buyerSignature: rest[sigIdx + 1] as `0x${string}`,
    decryptionSecret: kp.secret,
    wrappedContentKey: decodeWrapped(receipt.wrappedContentKey),
    envelope: decodeEnvelope(envelopeJson),
  });
  writeFileSync(out, plaintext);
  console.log(`Verified and decrypted → ${out} (${plaintext.length} bytes)`);
  console.log("Ownership proven locally. No network calls were made.");
  process.exit(0);
}

die(`unknown command: ${cmd ?? "(none)"}
commands: keygen | publish | sell | read`);
