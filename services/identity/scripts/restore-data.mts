#!/usr/bin/env tsx
/**
 * Frehold restore: download a snapshot from Arweave, verify, decrypt,
 * extract into the data dir.
 *
 * Usage:
 *   npx tsx --env-file=.env scripts/restore-data.mts                # latest from manifest
 *   npx tsx --env-file=.env scripts/restore-data.mts <txid>         # specific snapshot
 *   npx tsx --env-file=.env scripts/restore-data.mts --list         # list known snapshots
 *   npx tsx --env-file=.env scripts/restore-data.mts --extract /tmp/restore-test \
 *                                                          # restore into a dir instead of live data
 *
 * Env:
 *   FREHOLD_DATA_DIR       where the manifest lives / files restore to
 *   FREHOLD_SNAPSHOT_PASS  the AES passphrase (REQUIRED)
 */
import { createDecipheriv, scryptSync, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const LIST = args.includes("--list");
const EXTRACT_FLAG = args.indexOf("--extract");
const EXTRACT_DIR = EXTRACT_FLAG >= 0 ? args[EXTRACT_FLAG + 1] : null;
const TXID = args.find(a => /^[A-Za-z0-9_-]{40,}$/.test(a));

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.FREHOLD_DATA_DIR ?? join(HERE, "..", "data");
const TARGET_DIR = EXTRACT_DIR ?? DATA_DIR;
const PASS = process.env.FREHOLD_SNAPSHOT_PASS ?? "";

const manifestPath = join(DATA_DIR, "snapshot-manifest.json");
if (!existsSync(manifestPath)) { console.error("no snapshot-manifest.json in " + DATA_DIR); process.exit(1); }
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

if (LIST) {
  if (!manifest.snapshots?.length) { console.log("no snapshots recorded"); process.exit(0); }
  for (const s of [...manifest.snapshots].reverse())
    console.log(s.tx + "  " + s.date + "  " + s.files + " files  " + s.bytes + " bytes  sha256:" + s.sha256.slice(0, 12) + "…");
  process.exit(0);
}

const snap = TXID
  ? manifest.snapshots.find(s => s.tx === TXID)
  : manifest.snapshots[manifest.snapshots.length - 1];
if (!snap) { console.error("snapshot not found in manifest" + (TXID ? ": " + TXID : "")); process.exit(1); }

if (!PASS) { console.error("FREHOLD_SNAPSHOT_PASS required"); process.exit(1); }

console.log("restoring " + snap.tx + " (" + snap.date + ") into " + TARGET_DIR);

// ---- Download (redirect:true — arweave.net 302s to the actual gateway) ----
const res = await fetch("https://arweave.net/" + snap.tx, { redirect: "follow" });
if (!res.ok) { console.error("download failed: " + res.status); process.exit(1); }
const blob = Buffer.from(await res.arrayBuffer());

// ---- Verify ----
const sha256 = createHash("sha256").update(blob).digest("hex");
if (sha256 !== snap.sha256) { console.error("SHA-256 MISMATCH — snapshot corrupted or tampered. Aborting."); process.exit(1); }
console.log("sha256 verified: " + sha256);

// ---- Decrypt (layout: magic(8) | salt(16) | iv(12) | tag(16) | ciphertext) ----
if (blob.subarray(0, 8).toString("ascii") !== "FHSNAP01") { console.error("bad magic — not a Frehold snapshot"); process.exit(1); }
const salt = blob.subarray(8, 24), iv = blob.subarray(24, 36), tag = blob.subarray(36, 52), ct = blob.subarray(52);
const key = scryptSync(PASS, salt, 32);
let decipher;
try {
  decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
} catch (e: any) { console.error("init decrypt failed: " + e.message); process.exit(1); }
let tar: Buffer;
try {
  tar = Buffer.concat([decipher.update(ct), decipher.final()]);
} catch (e: any) { console.error("DECRYPT FAILED — wrong passphrase or tampered data. " + e.message); process.exit(1); }
console.log("decrypted: " + tar.length + " tar bytes");

// ---- Extract (ustar parser, reverses hashed long names via NAME-MAP.json) ----
let off = 0, count = 0;
const filesOut: { name: string; data: Buffer }[] = [];
let nameMap: Record<string, string> = {};
while (off + 512 <= tar.length) {
  const hdr = tar.subarray(off, off + 512);
  if (hdr.every(b => b === 0)) { off += 512; continue; } // end block(s)
  const name = hdr.subarray(0, 100).toString("utf8").replace(/\0+$/, "");
  const sizeStr = hdr.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
  const size = parseInt(sizeStr, 8) || 0;
  const data = tar.subarray(off + 512, off + 512 + size);
  if (name === "NAME-MAP.json") {
    try { nameMap = JSON.parse(data.toString("utf8")); } catch {}
  } else {
    filesOut.push({ name: nameMap[name] ?? name, data: Buffer.from(data) });
  }
  count++;
  off += 512 + size + ((512 - (size % 512)) % 512);
}
console.log("parsed " + filesOut.length + " file entries from archive");
mkdirSync(TARGET_DIR, { recursive: true });
for (const f of filesOut) {
  // Path safety: resolve and require the result to stay inside TARGET_DIR
  // (normalize catches "../" tricks; exact prefix + separator catches siblings).
  const dest = resolve(join(TARGET_DIR, f.name));
  const inside = dest === TARGET_DIR || dest.startsWith(TARGET_DIR.endsWith("/") ? TARGET_DIR : TARGET_DIR + "/");
  if (!inside) { console.error("path escape blocked: " + f.name); continue; }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, f.data);
  console.log("  restored " + f.name + " (" + f.data.length + " bytes)");
}
console.log("restore complete: " + filesOut.length + " files into " + TARGET_DIR);
