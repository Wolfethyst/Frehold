#!/usr/bin/env node
// db/migrate.mjs — JSON stores → SQLite. Self-verifying; FRESH-DB cutover.
//
// AUDITOR CONTRACT (evolved through de685a1 review + round-12 audit):
//  • counts + per-store checksums verified AGAINST THE JSON, INSIDE the tx —
//    a mismatch throws and rolls back EVERYTHING (bad rows can never be
//    committed by an exit(1) and then skipped forever by re-runs).
//  • Cutover policy: freeze JSON writes → migrate into a FRESH frehold.db.
//    A populated DB refuses without --resume (idempotent skip-guards +
//    inside-tx verification make drift loud, never half-fixed).
//  • --dry-run: the ENTIRE migration runs against an in-memory DB — real
//    JSON, real vault files, real chain lookups, zero disk writes. The
//    cutover-night rehearsal: run it on a COPY of the Fly volume first
//    (prod data WILL trip aborts the synthetic fixture never sees).
//
// ROUND 12 (audit of de685a1) mapping changes:
//  • intent_titles.creator_units (renamed from price_units): ONE meaning —
//    the creator's NET share (recorded perTitle wins; fallback = the writer's
    // own pro-rata formula on THIS intent's totals, never today's catalog).
//  • intents.creator_amount_units / fee_amount_units land as columns (fee
//    settlement is manual until the payment-contract era — keep the recorded
//    truth rather than re-deriving it later).
//  • paid_at: chain truth where resolvable (async pre-pass resolves txHash →
//    block timestamp BEFORE the tx opens; FREHOLD_MIGRATE_SKIP_CHAIN=1 to
//    skip). Unresolvable rows CLAMP into [created_at, expires_at] — the
//    watcher can only mark paid inside that window, and a paid_at after
//    expires_at poisons every later "paid inside the window?" query.
//  • derived deliveries: edition ATTRIBUTION — intent.createdAt vs the
//    current edition's editionPublishedAt: buyers who paid before the
//    current edition existed hold curEd-1 (exact at curEd=2; NOTEed clamp
//    to e1 otherwise). /api/claim hands them the current edition later as
//    its own edition_claim row.
//  • legacy 0%-fee rows: when feeDestination was truly null in the JSON, the
//    creator payout stands in as fee_destination (0% fee → 100% creator,
//    matching live split semantics). ASSUMPTION flagged to the auditor.
//  • aborts stay LOUD on: follows referencing unknown creators, strikes/
//    notices referencing unknown creators/titles (FK), duplicate txids
//    across legacy intents (round-5 bug era), unparseable times, missing
//    edition files. Find them on a dry-run snapshot, not on cutover night.
//
// Honest stamps (unchanged): non-current editions' published_at, created/
// updated stamps, wrapped_at = paid_at — all "STAMP"-marked in checksums.
// Beta pending codes are scrypt-hashed with fresh random salts on ingest.
// signups map dropped (documented). JSON files are NEVER modified.
//
// Usage:
//   node db/migrate.mjs                      # fresh DB required
//   node db/migrate.mjs --resume             # explicit re-run on existing DB
//   node db/migrate.mjs --dry-run            # everything, in-memory, no writes
//   FREHOLD_DATA_DIR=<dir>                   # data root (default ../data)
//   FREHOLD_MIGRATE_SKIP_CHAIN=1             # skip paid_at RPC enrichment

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash, scryptSync, randomBytes } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, initSchema, tx, DATA_ROOT } from "./open.mjs";

const DRY = process.argv.includes("--dry-run");
const RESUME = process.argv.includes("--resume");

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const tryReadJson = (p) => { try { return readJson(p); } catch { return null; } };
const S = (v) => (v == null ? "" : String(v));
const lower = (v) => (v == null ? null : String(v).toLowerCase());
const H = (lines) =>
  createHash("sha256").update(lines.slice().sort().join("\n")).digest("hex").slice(0, 16);
const epoch = (v) => {
  const n = typeof v === "string" ? Date.parse(v) : Number(v);
  if (!Number.isFinite(n)) throw new Error("unparseable time: " + JSON.stringify(v));
  return Math.trunc(n);
};

// Dry-run uses a throwaway in-memory DB: real JSON + real FS reads, zero
// disk residue, no migration_meta pollution. Normal mode opens the real file.
const db = DRY ? new DatabaseSync(":memory:") : openDb();

// Schema bootstrap ONLY when the DB is empty — a resume run must not re-exec
// CREATE TABLEs ("already exists" abort); a fresh DB needs them. The
// populated check below doubles as the fresh/resume discriminator.
const madeCheck = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='titles'").get().c;
if (madeCheck === 0) initSchema(db);

// Sticky migration epoch (NOT dry-run: nothing persists in memory mode).
// Stamped fields must be byte-identical across re-runs or run-2 checksums
// diverge from run-1 data. Migrator-owned table — the app never reads it.
const NOW = DRY
  ? Date.now()
  : (() => {
      db.exec("CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT) STRICT;");
      const ex = db.prepare("SELECT value FROM migration_meta WHERE key='epoch'").get();
      if (ex) return Number(ex.value);
      const now = Date.now();
      db.prepare("INSERT INTO migration_meta (key, value) VALUES ('epoch', ?)").run(String(now));
      return now;
    })();

// FRESH-DB gate (audit finding): a populated DB refuses without --resume.
if (!DRY) {
  const populated = ["profiles", "titles", "accounts", "intents", "usernames", "beta_signups"].some((t) => {
    try { return db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get() !== undefined; }
    catch { return false; }
  });
  if (populated && !RESUME) {
    console.error(`[MIGRATE] refusing: DB at ${DATA_ROOT} is not empty. Cut over into a FRESH db file (freeze writes first), or pass --resume for an intentional re-run.`);
    process.exit(1);
  }
}

// ── load sources (missing file ⇒ empty store; the JSON era allowed gaps) ──
const P = (...seg) => resolvePath(DATA_ROOT, ...seg);
const creatorsJson = tryReadJson(P("creators.json")) ?? [];
const catalogJson = tryReadJson(P("catalog.json")) ?? { titles: [] };
const betaJson = tryReadJson(P("beta.json")) ?? { verified: [], pending: {}, signups: {} };
const paymentsJson = tryReadJson(P("payments.json")) ?? { v: 1, intents: [] };
const followsJson = tryReadJson(P("follows.json")) ?? { v: 1, accounts: {} };
const dmcaJson = tryReadJson(P("dmca-notices.json")) ?? { notices: [], strikes: {} };
const feedbackJson = tryReadJson(P("feedback.json")) ?? { v: 1, reports: [] };
// round 13: usernames ← names.json {addr:{name,role,ts}} (written by the
// onboarding flow since 4a1af4c — first-write-wins lives in the PK; the
// UNIQUE name CHECK is enforced at ingest, duplicates NOTE loudly.
const namesJson = tryReadJson(P("names.json")) ?? {};
const escrowDir = P("escrow");

const stats = {};
const NOTES = [];
const bump = (s, key, ins) => {
  const st = (stats[s] ??= { inserted: 0, skipped: 0 });
  if (ins) st.inserted++; else st.skipped++;
};

// Source-side checksum projections (deterministic fields only — see header).
const src = { profiles: [], accounts: [], beta: [], titles: [], editions: [],
              intents: [], intent_titles: [], deliveries: [], follows: [],
              dmca_notices: [], strikes: [], feedback: [],
              usernames: [], publish_jobs: [], beta_signups: [] };

// ── paid_at chain pre-pass (BEFORE the tx opens; sync DB, async RPC) ──────
// Resolves each paid intent's txHash to its block timestamp. Failures are
// non-fatal: the row falls back to the [created, expires] clamp with a NOTE.
const PAID_TS = {};
if (process.env.FREHOLD_MIGRATE_SKIP_CHAIN !== "1") {
  const paidTxids = [...new Set((paymentsJson.intents ?? [])
    .filter((it) => (it.status ?? "pending") === "paid" && it.txHash)
    .map((it) => lower(it.txHash)))];
  if (paidTxids.length) {
    try {
      const { createPublicClient, http } = await import("viem");
      const { polygon } = await import("viem/chains");
      const client = createPublicClient({
        chain: polygon,
        transport: http(process.env.RPC_URL ?? undefined),
      });
      for (const txid of paidTxids) {
        try {
          const rcpt = await client.getTransactionReceipt({ hash: txid });
          const block = await client.getBlock({ blockNumber: rcpt.blockNumber });
          PAID_TS[txid] = Number(block.timestamp) * 1000;
        } catch (e) {
          NOTES.push(`NOTE chain lookup failed for ${txid} (${String(e?.message ?? e).slice(0, 80)}) — falling back to clamp`);
        }
      }
    } catch (e) {
      NOTES.push(`NOTE chain pre-pass unavailable (${String(e?.message ?? e).slice(0, 80)}) — all paid_at fall back to clamp`);
    }
  }
}

tx(db, () => {
  // ── profiles ← creators.json + catalog creators (FK feed) ──────────────
  const insProfile = db.prepare(
    "INSERT INTO profiles (address, pen_name, bio, created_at, updated_at) VALUES (?,?,?,?,?)");
  const seenProfiles = new Set();
  // creators.json entries are MIXED SHAPES: bare address strings AND
  // objects {address, name, tagline} (the allowlist-with-byline form).
  // lower(object) stringified to "[object object]" and dropped the byline —
  // caught on the LIVE cutover (creator search returned nothing).
  const addProfile = (entry) => {
    const obj = entry && typeof entry === "object" ? entry : null;
    const addr = lower(obj ? obj.address : entry);
    if (!addr || seenProfiles.has(addr)) return;
    seenProfiles.add(addr);
    src.profiles.push(addr);
    if (db.prepare("SELECT 1 FROM profiles WHERE address=?").get(addr))
      { bump("profiles", addr, false); return; }
    insProfile.run(addr, obj ? S(obj.name) : null, obj ? S(obj.tagline) : null, NOW, NOW);
    bump("profiles", addr, true);
  };
  for (const c of creatorsJson) addProfile(c);
  for (const t of catalogJson.titles ?? []) addProfile(t.creatorAddress);

  // ── titles + editions ← catalog.json ──────────────────────────────────
  const insTitle = db.prepare(`INSERT INTO titles (
    title_id, creator, medium, name, blurb, price_units, current_edition,
    payout_address, resale_royalty_pct, cover_url, tracks_json, arweave_tx,
    storage_mode, edition_note, published_at, edition_published_at, delisted_at,
    delist_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insEdition = db.prepare(`INSERT INTO editions (
    title_id, n, txid, sha256, bytes, published_at, envelope_path, vault_path)
    VALUES (?,?,?,?,?,?,?,?)`);

  for (const t of catalogJson.titles ?? []) {
    const id = t.id;
    if (!id) throw new Error("catalog title without id: " + JSON.stringify(t).slice(0, 120));
    if (String(id).includes("/"))
      throw new Error(`title id contains '/' (path-traversal vector): ${id}`);
    const priceUnits = Math.round(Number(t.priceUsd ?? 0) * 1e6);
    const curEd = Number.isFinite(Number(t.edition)) ? Math.trunc(Number(t.edition)) : 1;
    const delistedAt = t.delistedAt ? epoch(t.delistedAt) : null;

    src.titles.push([
      id, lower(t.creatorAddress), t.mediaType, t.title, S(t.blurb), priceUnits, curEd,
      lower(t.payoutAddress ?? t.creatorAddress), Math.max(0, Math.min(100, Number(t.resaleRoyaltyPct ?? 0))),
      S(t.coverUrl), t.tracks ? JSON.stringify(t.tracks) : "", S(t.arweaveTx),
      S(t.storageMode), S(t.editionNote),
      t.publishedAt ? String(t.publishedAt) : "0",
      t.editionPublishedAt ? epoch(t.editionPublishedAt) : "",
      delistedAt ?? "", S(t.delistReason),
    ].join("|"));

    if (db.prepare("SELECT 1 FROM titles WHERE title_id=?").get(id)) {
      bump("titles", id, false);
    } else {
      insTitle.run(
        id, lower(t.creatorAddress), String(t.mediaType), String(t.title), t.blurb ?? null,
        priceUnits, curEd, lower(t.payoutAddress ?? t.creatorAddress),
        Math.max(0, Math.min(100, Number(t.resaleRoyaltyPct ?? 0))),
        t.coverUrl ?? null, t.tracks ? JSON.stringify(t.tracks) : null,
        t.arweaveTx ?? null,                       // case-sensitive Arweave id
        t.storageMode ?? null, t.editionNote ?? null,
        t.publishedAt ?? 0,                        // round 14: shelf signal; 0 = legacy, never shelf-eligible
        t.editionPublishedAt ? epoch(t.editionPublishedAt) : null,
                                                    // round 11: epoch-ms; NaN aborts
        delistedAt, t.delistReason ?? null, NOW, NOW);
      bump("titles", id, true);
    }

    // One editions row per n = 1..current_edition. e1 lives at titles/<id>/,
    // e2+ at titles/<id>/e<n>/ (server.ts edition endpoint, verified).
    for (let n = 1; n <= curEd; n++) {
      const dir = n === 1 ? ["titles", id] : ["titles", id, "e" + n];
      const envPath = [...dir, "envelope.json"].join("/");
      const vaultPath = [...dir, "vault.json"].join("/");
      if (!existsSync(P(envPath)) || !existsSync(P(vaultPath)))
        throw new Error(`edition files MISSING for ${id} e${n}: ${envPath}`);
      const vault = readJson(P(vaultPath));
      const shaRaw = vault?.license?.contentHashSha256;
      // prod-rehearsal finding: the live writer emits sha256Hex() WITH the 0x
      // prefix (server.ts: `const digest = sha256Hex(bytes) as \`0x\${string}\``)
      // and stores it verbatim in license.contentHashSha256. The schema column
      // is bare 64-hex — normalize at ingest, LOUDLY, not silently:
      const sha = typeof shaRaw === "string" ? shaRaw.replace(/^0x/, "") : shaRaw;
      if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha))
        throw new Error(`bad contentHashSha256 in ${vaultPath}: ${String(shaRaw).slice(0, 80)}`);
      const txid = n === 1 ? (t.arweaveTx ?? null) : null; // e1 owns the upload
      const publishedAt = (n === curEd && t.editionPublishedAt) ? epoch(t.editionPublishedAt) : NOW;

      src.editions.push([id, n, S(txid), sha, envPath, vaultPath,
        publishedAt === NOW ? "STAMP" : publishedAt].join("|"));

      if (db.prepare("SELECT 1 FROM editions WHERE title_id=? AND n=?").get(id, n)) {
        bump("editions", `${id}/e${n}`, false);
      } else {
        insEdition.run(id, n, txid, sha, null, publishedAt, envPath, vaultPath);
        bump("editions", `${id}/e${n}`, true);
      }
    }
  }

  // ── accounts ← data/escrow/<slug>.json (v1 and v2 rows) ────────────────
  const insAccount = db.prepare(`INSERT INTO accounts (
    email, blob, check_string, pin_verifier_hash, pin_salt, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?)`);
  let escrowFiles = [];
  try { escrowFiles = readdirSync(escrowDir).filter((f) => f.endsWith(".json")); } catch {}
  for (const f of escrowFiles) {
    const j = readJson(resolvePath(escrowDir, f));
    if (!j.email) throw new Error(`escrow file without email: ${f}`);
    const blobStr = JSON.stringify(j.blob);
    src.accounts.push([j.email, blobStr, S(j.checkString), S(j.pinVerifierHash), S(j.pinSalt)].join("|"));
    if (db.prepare("SELECT 1 FROM accounts WHERE email=? COLLATE NOCASE").get(j.email))
      { bump("accounts", j.email, false); continue; }
    insAccount.run(j.email, blobStr, String(j.checkString),
      j.pinVerifierHash ?? null, j.pinSalt ?? null, NOW, NOW);
    bump("accounts", j.email, true);
  }

  // ── beta_emails ← beta.json (codes hashed on ingest; signups dropped) ──
  const insBeta = db.prepare(`INSERT INTO beta_emails (
    email, code_hash, code_salt, code_ts, tries, verified_at) VALUES (?,?,?,?,?,?)`);
  const seenBeta = new Set();
  const betaSeen = (e) => {
    if (seenBeta.has(e)) { NOTES.push(`WARN beta_emails duplicate email: ${e}`); return true; }
    seenBeta.add(e); return false;
  };
  for (const e of betaJson.verified ?? []) {
    const em = String(e).toLowerCase();
    if (betaSeen(em)) continue;
    src.beta.push([em, "verified", 0].join("|"));
    if (db.prepare("SELECT 1 FROM beta_emails WHERE email=? COLLATE NOCASE").get(em))
      { bump("beta_emails", em, false); continue; }
    insBeta.run(em, null, null, null, 0, NOW);
    bump("beta_emails", em, true);
  }
  for (const [e, rec] of Object.entries(betaJson.pending ?? {})) {
    if (!rec?.code) continue;               // burned/stale rows carry nothing
    const em = String(e).toLowerCase();
    if (betaSeen(em)) continue;
    const salt = randomBytes(16).toString("hex");
    const hash = scryptSync(String(rec.code), salt, 64).toString("hex");
    const tries = Math.trunc(Number(rec.tries ?? 0));
    src.beta.push([em, "pending", tries].join("|"));
    if (db.prepare("SELECT 1 FROM beta_emails WHERE email=? COLLATE NOCASE").get(em))
      { bump("beta_emails", em, false); continue; }
    insBeta.run(em, hash, salt, rec.ts ?? null, tries, null);
    bump("beta_emails", em, true);
  }

  // ── intents + intent_titles + deliveries ← payments.json ───────────────
  const insIntent = db.prepare(`INSERT INTO intents (
    ref, buyer, chain_id, usdc, medium, status, txid, paid_units, collection_id,
    bundle_pct, creator_payout, fee_destination, fee_bps, total_units,
    creator_amount_units, fee_amount_units, price_usd_listed,
    eu_consent_version, eu_consent_at, created_at, expires_at,
    paid_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insIT = db.prepare("INSERT INTO intent_titles (ref, title_id, creator_units) VALUES (?,?,?)");
  const insDel = db.prepare(`INSERT INTO deliveries (
    ref, source, title_id, buyer, edition, wrapped_at) VALUES (?,?,?,?,?,?)`);
  const getTitle = db.prepare(
    "SELECT current_edition, price_units, edition_published_at FROM titles WHERE title_id=?");

  // duplicate txid abort (round-5 bug era could have produced these)
  const seenTx = new Set();
  const _dd = new Set();   // derived-delivery idempotence keys (title|buyer|edition)
  for (const it of paymentsJson.intents ?? []) {
    if ((it.status ?? "pending") === "paid" && it.txHash) {
      const k = lower(it.txHash);
      if (seenTx.has(k))
        throw new Error(`DUPLICATE txHash across legacy intents: ${k} (txid UNIQUE — reconcile on the snapshot first)`);
      seenTx.add(k);
    }
  }

  for (const it of paymentsJson.intents ?? []) {
    const ref = it.id;
    if (!ref) throw new Error("intent without id: " + JSON.stringify(it).slice(0, 120));
    const num = (v, what) => {
      const n = Math.trunc(Number(v));
      if (!Number.isFinite(n)) throw new Error(`intent ${ref}: bad ${what}: ${JSON.stringify(v)}`);
      return n;
    };
    const buyer = lower(it.buyerAddress);
    if (!buyer) throw new Error(`intent ${ref}: missing buyerAddress`);
    const totalUnits = num(it.totalUnits, "totalUnits");
    const paidUnits = it.paidUnits != null ? num(it.paidUnits, "paidUnits") : null;
    const status = it.status ?? "pending";
    const txid = it.txHash ? lower(it.txHash) : null;
    const createdAt = epoch(it.createdAt), expiresAt = epoch(it.expiresAt);
    // paid_at: chain truth → recorded paidAt → clamp into [created, expires].
    const chainTs = (status === "paid" && txid) ? (PAID_TS[txid] ?? null) : null;
    let paidStamp = null;
    if (status === "paid") {
      if (chainTs != null) paidStamp = chainTs;
      else if (it.paidAt) paidStamp = epoch(it.paidAt);
      else {
        paidStamp = Math.min(Math.max(NOW, createdAt), expiresAt);
        NOTES.push(`NOTE paid_at clamped into [created,expires] for legacy intent ${ref} (no on-chain ts resolvable)`);
      }
    }
    const consent = it.euConsent ?? null;
    const listed = it.listPriceUsd != null ? Math.round(Number(it.listPriceUsd) * 1e6) : null;
    // Settlement totals (audit #1b): recorded values win; else derive from
    // THIS intent's own fee split — never from today's anything.
    const feeBpsNum = num(it.feeBps ?? 0, "feeBps");
    const creatorAmt = it.creatorAmountUnits != null ? num(it.creatorAmountUnits, "creatorAmountUnits")
      : (feeBpsNum > 0 && it.feeAmountUnits != null
          ? totalUnits - num(it.feeAmountUnits, "feeAmountUnits")
          : (feeBpsNum > 0 ? Math.trunc(totalUnits * (10000 - feeBpsNum) / 10000) : totalUnits));
    const feeAmt = it.feeAmountUnits != null ? num(it.feeAmountUnits, "feeAmountUnits")
      : totalUnits - creatorAmt;
    if (creatorAmt + feeAmt !== totalUnits)
      throw new Error(`intent ${ref}: creator(${creatorAmt}) + fee(${feeAmt}) != total(${totalUnits})`);
    // Legacy 0%-fee rows: creator payout stands in for the fee destination
    // (0% fee → 100% creator). Flagged to the auditor as an assumption.
    const creatorPay = lower(it.creatorPayoutAddress);
    if (!creatorPay) throw new Error(`intent ${ref}: missing creatorPayoutAddress`);
    const feeDest = lower(it.feeDestination) ?? creatorPay;

    src.intents.push([ref, buyer, num(it.chainId, "chainId"), S(it.usdc), "direct", status, S(txid),
      S(paidUnits), S(it.collectionId), S(it.bundlePct), creatorPay, feeDest,
      feeBpsNum, totalUnits, creatorAmt, feeAmt, S(listed),
      S(consent?.version), consent ? epoch(consent.at) : "",
      createdAt, expiresAt, paidStamp == null ? "" : (paidStamp === NOW ? "STAMP" : paidStamp),
    ].join("|"));

    if (db.prepare("SELECT 1 FROM intents WHERE ref=?").get(ref)) { bump("intents", ref, false); }
    else {
      insIntent.run(
        ref, buyer, num(it.chainId, "chainId"), String(it.usdc), "direct", status,
        txid, paidUnits, it.collectionId ?? null, it.bundlePct ?? null,
        creatorPay, feeDest, feeBpsNum, totalUnits, creatorAmt, feeAmt,
        listed, consent?.version ?? null, consent ? epoch(consent.at) : null,
        createdAt, expiresAt, paidStamp);
      bump("intents", ref, true);
    }

    // intent_titles (round 12): creator_units = creator's NET share.
    // Recorded perTitle wins. Fallback = the writer's own pro-rata on THIS
    // intent's totals (last title takes the rounding remainder, mirroring
    // server.ts) — never today's catalog price.
    const perTitle = Array.isArray(it.perTitle) ? it.perTitle : [];
    const seenIT = new Set(perTitle.map((x) => x.titleId));
    const perShareFallback = (tid) => {
      const ids = it.titleIds ?? [];
      if (ids.length <= 1) return creatorAmt;
      const shares = Math.floor(creatorAmt / ids.length);
      return tid === ids[ids.length - 1] ? creatorAmt - shares * (ids.length - 1) : shares;
    };
    for (const li of perTitle) {
      const dbTitle = getTitle.get(li.titleId);
      const snap = li.creatorUnits != null
        ? Math.trunc(Number(li.creatorUnits))
        : perShareFallback(li.titleId);
      if (snap == null) { NOTES.push(`WARN intent_titles missing-title ${ref} ${li.titleId}`); continue; }
      src.intent_titles.push([ref, li.titleId, snap].join("|"));
      if (db.prepare("SELECT 1 FROM intent_titles WHERE ref=? AND title_id=?").get(ref, li.titleId))
        { bump("intent_titles", `${ref}/${li.titleId}`, false); continue; }
      insIT.run(ref, li.titleId, snap);
      bump("intent_titles", `${ref}/${li.titleId}`, true);
    }
    for (const tid of it.titleIds ?? []) {
      if (seenIT.has(tid)) continue;
      const dbTitle = getTitle.get(tid);
      if (!dbTitle) { NOTES.push(`WARN intent_titles missing-title ${ref} ${tid}`); continue; }
      const snap = perShareFallback(tid);
      src.intent_titles.push([ref, tid, snap].join("|"));
      if (db.prepare("SELECT 1 FROM intent_titles WHERE ref=? AND title_id=?").get(ref, tid))
        { bump("intent_titles", `${ref}/${tid}`, false); continue; }
      insIT.run(ref, tid, snap);
      NOTES.push(`NOTE intent_titles pro-rata fallback (no perTitle snapshot): ${ref} ${tid}`);
      bump("intent_titles", `${ref}/${tid}`, true);
    }

    // deliveries: DERIVED with EDITION ATTRIBUTION (round 12 audit #3) —
    // buyers who paid BEFORE the current edition was published hold curEd-1
    // (/api/creator/edition re-points vaultPath; /api/claim upgrades later
    // as its own edition_claim row). curEd-1 is exact at curEd=2; a wider
    // gap clamps to e1 with a NOTE.
    if (status === "paid") {
      for (const tid of it.titleIds ?? []) {
        const dbTitle = getTitle.get(tid);
        if (!dbTitle) { NOTES.push(`WARN deliveries missing-title ${ref} ${tid}`); continue; }
        let ed = dbTitle.current_edition;
        const edPub = dbTitle.edition_published_at;
        if (edPub && createdAt < edPub && ed > 1) {
          ed = ed - 1;
          if (dbTitle.current_edition > 2)
            NOTES.push(`NOTE deliveries edition-gap: ${ref}/${tid} attributed e${ed} of ${dbTitle.current_edition} — createdAt precedes ALL recorded editions, clamped to e1`);
        }
        const key = `${tid}|${buyer}|${ed}`;
        if (_dd.has(key)) {
          NOTES.push(`NOTE deliveries duplicate derived row collapsed: ${ref} ${key}`);
          continue;                               // UNIQUE(title,buyer,edition) idempotence
        }
        _dd.add(key);
        src.deliveries.push([ref, "purchase", tid, buyer, ed,
          paidStamp === NOW ? "STAMP" : paidStamp].join("|"));
        if (db.prepare("SELECT 1 FROM deliveries WHERE title_id=? AND buyer=? AND edition=?")
            .get(tid, buyer, ed))
          { bump("deliveries", `${ref}/${tid}`, false); continue; }
        insDel.run(ref, "purchase", tid, buyer, ed, paidStamp);
        bump("deliveries", `${ref}/${tid}`, true);
      }
    }
  }


  // ── follows ← follows.json {accounts:{follower:{creator:label}}} ────────
  const insFollow = db.prepare("INSERT INTO follows (follower, creator, label, followed_at) VALUES (?,?,?,?)");
  for (const [followerRaw, mine] of Object.entries(followsJson.accounts ?? {})) {
    const follower = lower(followerRaw);
    for (const [creatorRaw, label] of Object.entries(mine ?? {})) {
      const creator = lower(creatorRaw);
      src.follows.push([follower, creator, S(label)].join("|"));
      if (db.prepare("SELECT 1 FROM follows WHERE follower=? AND creator=?").get(follower, creator))
        { bump("follows", `${follower}→${creator}`, false); continue; }
      if (!db.prepare("SELECT 1 FROM profiles WHERE address=?").get(creator))
        throw new Error(`follow references UNKNOWN creator profile: ${creator} (follower ${follower}) — aborting; dry-run on the volume snapshot will catch this before cutover`);
      insFollow.run(follower, creator, label ?? null, NOW);
      bump("follows", `${follower}→${creator}`, true);
    }
  }

  // ── dmca_notices + strikes ← dmca-notices.json ─────────────────────────
  const insNotice = db.prepare(`INSERT INTO dmca_notices (
    id, title_id, complainant_email, notice_text, received_at, counter_deadline, action, creator)
    VALUES (?,?,?,?,?,?,?,?)`);
  for (const n of dmcaJson.notices ?? []) {
    if (!n.id) throw new Error("dmca notice without id");
    // Round 11: received_at is INTEGER NOT NULL; counter_deadline INTEGER.
    // epoch() THROWS on unparseable input — a notice whose clock we cannot
    // read is a notice we cannot defend. Legacy notices name no creator.
    const rcvd = epoch(n.receivedAt);
    const deadline = n.counterWindowEnds ? epoch(n.counterWindowEnds) : null;
    const noticeCreator = lower(n.creatorAddress);
    if (n.titleId && !db.prepare("SELECT 1 FROM titles WHERE title_id=?").get(n.titleId))
      throw new Error(`dmca notice ${n.id} references UNKNOWN title: ${n.titleId} — aborting (FK); reconcile on the snapshot`);
    if (noticeCreator && !seenProfiles.has(noticeCreator) &&
        !db.prepare("SELECT 1 FROM profiles WHERE address=?").get(noticeCreator))
      throw new Error(`dmca notice ${n.id} references UNKNOWN creator: ${noticeCreator} — aborting (FK); reconcile on the snapshot`);
    src.dmca_notices.push([n.id, S(n.titleId), S(n.complainantEmail), S(n.noticeText),
      rcvd, deadline ?? "", S(n.action ?? "delisted"), S(noticeCreator)].join("|"));
    if (db.prepare("SELECT 1 FROM dmca_notices WHERE id=?").get(n.id))
      { bump("dmca_notices", n.id, false); continue; }
    insNotice.run(n.id, n.titleId ?? null, n.complainantEmail ?? null, String(n.noticeText),
      rcvd, deadline, n.action ?? "delisted", noticeCreator);
    bump("dmca_notices", n.id, true);
  }
  const insStrike = db.prepare("INSERT INTO strikes (creator, count, updated_at) VALUES (?,?,?)");
  for (const [creatorRaw, count] of Object.entries(dmcaJson.strikes ?? {})) {
    const creator = lower(creatorRaw);
    const n = Math.trunc(Number(count));
    src.strikes.push([creator, n].join("|"));
    if (db.prepare("SELECT 1 FROM strikes WHERE creator=?").get(creator))
      { bump("strikes", creator, false); continue; }
    if (!db.prepare("SELECT 1 FROM profiles WHERE address=?").get(creator))
      throw new Error(`strike references UNKNOWN creator profile: ${creator} — aborting (FK); reconcile on the snapshot`);
    insStrike.run(creator, n, NOW);
    bump("strikes", creator, true);
  }

  // ── feedback ← feedback.json ───────────────────────────────────────────
  const insFb = db.prepare(`INSERT INTO feedback (
    id, kind, body, from_addr, status, key, created_at) VALUES (?,?,?,?,?,?,?)`);
  for (const r of feedbackJson.reports ?? []) {
    if (!r.id) throw new Error("feedback report without id");
    const stamp = r.ts != null ? Math.trunc(Number(r.ts)) : NOW;
    src.feedback.push([r.id, S(r.kind), S(r.text), S(lower(r.from)),
      S(r.status ?? "new"), S(r.key), stamp === NOW ? "STAMP" : stamp].join("|"));
    if (db.prepare("SELECT 1 FROM feedback WHERE id=?").get(r.id))
      { bump("feedback", r.id, false); continue; }
    insFb.run(r.id, r.kind ?? null, String(r.text ?? ""), lower(r.from) ?? null,
      r.status ?? "new", r.key ?? null, stamp);
    bump("feedback", r.id, true);
  }

  // ── verification (auditor's contract): counts + per-store checksums ───────
  // INSIDE the tx — a mismatch throws and rolls back EVERYTHING.
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const verify = [];
  let fail = 0;
  const check = (store, dbLines) => {
    const sHash = H(src[store]), dHash = H(dbLines.map((r) => r.join("|")));
    const ok = src[store].length === dbLines.length && sHash === dHash;
    if (!ok) fail++;
    verify.push(`[VERIFY] ${store.padEnd(14)} json=${String(src[store].length).padStart(3)} db=${String(dbLines.length).padStart(3)} checksum=${ok ? "OK" : `MISMATCH src=${sHash} db=${dHash}`}`);
  };

  // ── usernames ← names.json ─────────────────────────────────────────
  {
    const insU = db.prepare(`INSERT INTO usernames (address, name, role, claimed_at, updated_at)
      VALUES (?,?,?,?,?)`);
    const seenNames = new Map();
    for (const [addrRaw, rec] of Object.entries(namesJson)) {
      const addr = lower(addrRaw);
      if (!/^0x[0-9a-f]{40}$/.test(addr))
        { NOTES.push(`WARN usernames bad address: ${addrRaw}`); continue; }
      const nm = S(rec?.name).trim();
      if (!nm || nm.length > 60)
        { NOTES.push(`WARN usernames missing/overlong name: ${addr}`); continue; }
      const role = ["buyer","creator","both"].includes(rec?.role) ? rec.role : null;
      // round-13 audit fix: src.usernames.push moved BELOW all skip paths.
      // (The original pushed before the dup/collision checks, so a duplicate
      // name counted on the JSON side but never inserted → checksum mismatch
      // → VERIFY failed → the WHOLE migration rolled back. The checksum
      // contract demands src count exactly what lands in the DB.)
      const row = db.prepare("SELECT name FROM usernames WHERE address=?").get(addr);
      const dup = seenNames.get(nm.toLowerCase());
      const nameClash = db.prepare("SELECT address FROM usernames WHERE name=? COLLATE NOCASE AND address<>?")
        .get(nm, addr);
      if (dup || nameClash) {
        const holder = dup ?? nameClash.address;
        NOTES.push(`WARN usernames duplicate/colliding name "${nm}" (${addr} vs ${holder}) — inserting only the first holder`);
        continue;
      }
      seenNames.set(nm.toLowerCase(), addr);
      if (row) { src.usernames.push([addr, nm, S(role)].join("|")); bump("usernames", addr, false); continue; }
      src.usernames.push([addr, nm, S(role)].join("|"));
      insU.run(addr, nm, role, epoch(rec?.ts) || NOW, NOW);
      bump("usernames", addr, true);
    }
  }

  // ── beta_signups ← beta.json signups map ─────────────────────────────
  {
    const insBS = db.prepare(`INSERT INTO beta_signups (email, name, role, status, referred_by, created_at)
      VALUES (?,?,?,?,?,?)`);
    const seen = new Set();
    for (const [email, rec] of Object.entries(betaJson.signups ?? {})) {
      const em = S(email).toLowerCase();
      if (!em || !em.includes("@")) { NOTES.push(`WARN beta_signups bad email: ${email}`); continue; }
      if (seen.has(em)) { NOTES.push(`WARN beta_signups duplicate email: ${em}`); continue; }
      seen.add(em);
      const nm = S(rec?.penName ?? rec?.name) || null;   // live field is penName
      const role = ["buyer","creator","both"].includes(rec?.role) ? rec.role : null;
      const status = ["pending","approved","denied"].includes(rec?.status) ? rec.status : "pending";
      const refBy = S(rec?.referredBy) || null;
      const row = db.prepare("SELECT 1 FROM beta_signups WHERE email=?").get(em);
      if (row) { src.beta_signups.push([em, S(nm), S(role), S(refBy), status].join("|")); bump("beta_signups", em, false); continue; }
      src.beta_signups.push([em, S(nm), S(role), S(refBy), status].join("|"));
      insBS.run(em, nm, role, status, refBy, rec?.ts ? epoch(rec.ts) : NOW);
      bump("beta_signups", em, true);
    }
  }

  // ── publish_jobs: EMPTY at migration ─────────────────────────────────
  // The JSON era had no publish-job ledger (uploads were fire-and-forget
  // with no verification state). Nothing to ingest; the table exists so
  // cutover-era code has a home.

  check("profiles", all("SELECT address FROM profiles").map((r) => [r.address]));
  check("accounts", all(`SELECT email, blob, COALESCE(pin_verifier_hash,'') pv,
    COALESCE(pin_salt,'') ps, check_string FROM accounts`)
    .map((r) => [r.email, r.blob, r.check_string, r.pv, r.ps]));
  check("beta", all(`SELECT email, CASE WHEN verified_at IS NULL THEN 'pending' ELSE 'verified' END s,
    tries FROM beta_emails`)
    .map((r) => [String(r.email).toLowerCase(), r.s, r.tries]));
  check("titles", all(`SELECT title_id, creator, medium, name, COALESCE(blurb,'') b,
    price_units, current_edition, payout_address, resale_royalty_pct,
    COALESCE(cover_url,'') cu, COALESCE(tracks_json,'') tj, COALESCE(arweave_tx,'') ax,
    COALESCE(storage_mode,'') sm, COALESCE(edition_note,'') en,
    COALESCE(CAST(published_at AS TEXT),'0') pa,
    COALESCE(CAST(edition_published_at AS TEXT),'') ep,
    COALESCE(CAST(delisted_at AS TEXT),'') da, COALESCE(delist_reason,'') dr FROM titles`)
    .map((r) => [r.title_id, r.creator, r.medium, r.name, r.b, r.price_units, r.current_edition,
      r.payout_address, r.resale_royalty_pct, r.cu, r.tj, r.ax, r.sm, r.en, r.pa, r.ep, r.da, r.dr]));
  check("editions", all(`SELECT title_id, n, COALESCE(txid,'') tx, sha256, envelope_path, vault_path,
    CASE WHEN published_at = ? THEN 'STAMP' ELSE CAST(published_at AS TEXT) END pa FROM editions`, NOW)
    .map((r) => [r.title_id, r.n, r.tx, r.sha256, r.envelope_path, r.vault_path, r.pa]));
  check("intents", all(`SELECT ref, buyer, chain_id, usdc, medium, status, COALESCE(txid,'') tx,
    COALESCE(CAST(paid_units AS TEXT),'') pu, COALESCE(collection_id,'') ci,
    COALESCE(CAST(bundle_pct AS TEXT),'') bp, creator_payout, fee_destination, fee_bps,
    total_units, creator_amount_units, fee_amount_units,
    COALESCE(CAST(price_usd_listed AS TEXT),'') pl, COALESCE(eu_consent_version,'') cv,
    COALESCE(CAST(eu_consent_at AS TEXT),'') ca, created_at, expires_at,
    CASE WHEN paid_at = ? THEN 'STAMP' WHEN paid_at IS NULL THEN '' ELSE CAST(paid_at AS TEXT) END pa
    FROM intents`, NOW)
    .map((r) => [r.ref, r.buyer, r.chain_id, r.usdc, r.medium, r.status, r.tx, r.pu, r.ci, r.bp,
      r.creator_payout, r.fee_destination, r.fee_bps, r.total_units, r.creator_amount_units,
      r.fee_amount_units, r.pl, r.cv, r.ca, r.created_at, r.expires_at, r.pa]));
  check("intent_titles", all("SELECT ref, title_id, creator_units FROM intent_titles")
    .map((r) => [r.ref, r.title_id, r.creator_units]));
  check("deliveries", all(`SELECT COALESCE(ref,'') ref, source, title_id, buyer, edition,
    CASE WHEN wrapped_at = ? THEN 'STAMP' ELSE CAST(wrapped_at AS TEXT) END wa FROM deliveries`, NOW)
    .map((r) => [r.ref, r.source, r.title_id, r.buyer, r.edition, r.wa]));
  check("follows", all("SELECT follower, creator, COALESCE(label,'') l FROM follows")
    .map((r) => [r.follower, r.creator, r.l]));
  check("dmca_notices", all(`SELECT id, COALESCE(title_id,'') ti, COALESCE(complainant_email,'') ce,
    notice_text, CAST(received_at AS TEXT) ra, COALESCE(CAST(counter_deadline AS TEXT),'') cd, action,
    COALESCE(creator,'') cr FROM dmca_notices`)
    .map((r) => [r.id, r.ti, r.ce, r.notice_text, r.ra, r.cd, r.action, r.cr]));
  check("strikes", all("SELECT creator, count FROM strikes").map((r) => [r.creator, r.count]));
  check("feedback", all(`SELECT id, COALESCE(kind,'') k, body, COALESCE(from_addr,'') fa, status,
    COALESCE(key,'') ke, CASE WHEN created_at = ? THEN 'STAMP' ELSE CAST(created_at AS TEXT) END ca
    FROM feedback`, NOW).map((r) => [r.id, r.k, r.body, r.fa, r.status, r.ke, r.ca]));

  check("beta_signups", all(`SELECT email, COALESCE(name,'') n, COALESCE(role,'') r,
    COALESCE(referred_by,'') rb, status FROM beta_signups`)
    .map((r) => [r.email, r.n, r.r, r.rb, r.status]));

  check("usernames", all("SELECT address, name, COALESCE(role,'') r FROM usernames")
    .map((r) => [r.address, r.name, r.r]));

  if (fail)
    throw new Error(`[VERIFY] FAILURES: ${fail} — transaction rolled back, DB unchanged`);
});

// ── report (only reachable on a COMMITTED, VERIFIED state) ────────────────
let totalIns = 0, totalSkip = 0;
for (const [store, s] of Object.entries(stats)) {
  console.log(`[MIGRATE] ${store.padEnd(14)} inserted=${s.inserted} skipped=${s.skipped}`);
  totalIns += s.inserted; totalSkip += s.skipped;
}
console.log(`[MIGRATE] TOTAL inserted=${totalIns} skipped=${totalSkip}`);
for (const n of NOTES) console.log("[NOTE]", n);
console.log(DRY ? "[DRY-RUN] in-memory DB discarded — no files written" : "[MIGRATE] committed");
db.close();
