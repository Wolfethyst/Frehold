#!/usr/bin/env tsx
/**
 * Frehold operational snapshot -> Arweave.
 *
 * Backs up the Fly data dir (catalog, title vaults, creators, covers,
 * escrow blobs, beta list) as ONE AES-256-GCM encrypted tarball, uploaded
 * via the existing Turbo/x402 publisher rail. Tags identify it as a
 * snapshot so restore/audit can find them by the operator address's
 * upload history.
 *
 * Exclusions: nothing — escrow blobs are PIN-sealed ciphertext but they
 * ARE users' invisible wallets, so they back up; the AES layer protects
 * the whole archive at rest.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/snapshot-data.mts            # live run
 *   npx tsx --env-file=.env scripts/snapshot-data.mts --dry-run  # show size, upload nothing
 *
 * Env:
 *   FREHOLD_DATA_DIR       data dir to snapshot (default ../data)
 *   FREHOLD_SNAPSHOT_PASS  passphrase for AES-256-GCM (REQUIRED, >=12 chars)
 *   Arweave/x402 vars — same rail as deploys
 */
import { createCipheriv, randomBytes, scryptSync, createHash } from "node:crypto";
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.FREHOLD_DATA_DIR ?? join(HERE, "..", "data");
const PASS = process.env.FREHOLD_SNAPSHOT_PASS ?? "";

if (!PASS || PASS.length < 12) {
  console.error("FREHOLD_SNAPSHOT_PASS missing or under 12 chars — refusing to snapshot unencrypted.");
  process.exit(1);
}

// ---- Collect files (recursive; the manifest itself is skipped by name) ----
function walk(dir: string, acc: string[]) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (name !== "snapshot-manifest.json") acc.push(p);
  }
}
const files: string[] = [];
walk(DATA_DIR, files);

if (!files.length) {
  console.error("No files found under", DATA_DIR, "- nothing to snapshot. Wrong FREHOLD_DATA_DIR?");
  process.exit(1);
}

// ---- Minimal ustar tar — no external deps ----
const entries = files.sort().map((abs) => ({
  rel: relative(DATA_DIR, abs).split("\\").join("/"),
  data: readFileSync(abs),
}));

function tarHeader(name: string, size: number): Buffer {
  const b = Buffer.alloc(512, 0);
  b.write(name, 0);                                   // name (<=99 chars enforced by caller)
  b.write("000664\0", 100);                           // mode
  b.write("000000\0", 108);                           // uid
  b.write("000000\0", 116);                           // gid
  b.write(size.toString(8).padStart(11, "0") + "\0", 124); // size
  b.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136); // mtime
  b.write("        ", 148);                           // checksum placeholder
  b.write("0", 156);                                  // typeflag: regular file
  b.write("ustar\0", 257); b.write("00", 263);         // magic/version
  const sum = b.reduce((x, y) => x + y, 0);
  b.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return b;
}

// Long paths (>99 chars) get hashed short names + a NAME-MAP.json member
// so restore can reverse them.
const nameMap: Record<string, string> = {};
const chunks: Buffer[] = [];
for (const e of entries) {
  let rel = e.rel;
  if (rel.length > 99) {
    const short = "L" + createHash("sha1").update(rel).digest("hex").slice(0, 30);
    nameMap[short] = rel;
    rel = short;
  }
  chunks.push(tarHeader(rel, e.data.length), e.data);
  const pad = (512 - (e.data.length % 512)) % 512;
  if (pad) chunks.push(Buffer.alloc(pad, 0));
}
if (Object.keys(nameMap).length) {
  const mapJson = Buffer.from(JSON.stringify(nameMap));
  chunks.push(tarHeader("NAME-MAP.json", mapJson.length), mapJson);
  const pad2 = (512 - (mapJson.length % 512)) % 512;
  if (pad2) chunks.push(Buffer.alloc(pad2, 0));
}
chunks.push(Buffer.alloc(1024, 0)); // end-of-archive
const tar = Buffer.concat(chunks);

// ---- AES-256-GCM envelope ----
// layout: magic(8) "FHSNAP01" | salt(16) | iv(12) | tag(16) | ciphertext
const salt = randomBytes(16);
const key = scryptSync(PASS, salt, 32);
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const enc = Buffer.concat([cipher.update(tar), cipher.final()]);
const tag = cipher.getAuthTag();
const blob = Buffer.concat([
  Buffer.from("FHSNAP01", "ascii"), salt, iv, tag, enc,
]);

const manifestPath = join(DATA_DIR, "snapshot-manifest.json");
type Snap = { ts: number; date: string; files: number; bytes: number; tx: string | null; sha256: string };
const manifest: { snapshots: Snap[] } = existsSync(manifestPath)
  ? JSON.parse(readFileSync(manifestPath, "utf8"))
  : { snapshots: [] };

const sha256 = createHash("sha256").update(blob).digest("hex");

console.log("snapshot: " + entries.length + " files, " + tar.length + " tar bytes, " + blob.length + " encrypted bytes");
console.log("          sha256 " + sha256);

if (DRY) {
  console.log("dry-run: manifest untouched, nothing uploaded.");
  process.exit(0);
}

// ---- Upload via the publisher Turbo rail ----
const keyfile = process.env.FREHOLD_ARWEAVE_KEYFILE ?? process.env.FREHOLD_ANT_KEYFILE ?? "";
if (!keyfile || !existsSync(keyfile)) {
  console.error("Arweave keyfile env (FREHOLD_ARWEAVE_KEYFILE) not set/found - snapshot prepared but NOT uploaded.");
  process.exit(1);
}
const { TurboFactory, EthereumSigner, ArweaveSigner } = await import("@ardrive/turbo-sdk");
const jwk2 = JSON.parse(readFileSync(keyfile, "utf8"));
const evmFeeKey = process.env.FREHOLD_X402_KEY ?? process.env.FREHOLD_PUBLISHER_KEY ?? "";
const useArweave = process.env.FREHOLD_SNAPSHOT_TOKEN === "arweave" || !evmFeeKey;
const turbo = TurboFactory.authenticated({
  signer: useArweave
    ? new ArweaveSigner(jwk2)
    : new EthereumSigner(evmFeeKey.startsWith("0x") ? evmFeeKey : "0x" + evmFeeKey),
  token: useArweave ? "arweave" : "base-usdc",
});

const result = await turbo.uploadFile({
  fileStreamFactory: () => blob,
  fileSizeFactory: () => blob.byteLength,
  dataItemOpts: { tags: [
    { name: "Content-Type", value: "application/octet-stream" },
    { name: "App-Name", value: "Frehold" },
    { name: "Frehold-Type", value: "snapshot" },
    { name: "Frehold-Snapshot-Date", value: new Date().toISOString() },
    { name: "Frehold-Snapshot-Sha256", value: sha256 },
  ] },
});
const tx = result?.id ?? null;
if (!tx) { console.error("Turbo returned no txId: " + JSON.stringify(result ?? {}).slice(0, 300)); process.exit(1); }

const snap: Snap = {
  ts: Date.now(), date: new Date().toISOString(), files: entries.length,
  bytes: blob.length, tx, sha256,
};
manifest.snapshots.push(snap);
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
console.log("uploaded: " + tx);
console.log("arweave: https://arweave.net/" + tx);
console.log("manifest updated: " + manifestPath);
