#!/usr/bin/env node
// db/migrate.mjs — JSON stores → SQLite. One-shot, RE-RUNNABLE, SELF-VERIFYING.
//
// Auditor's contract: verifies COUNT(*) + per-store checksums against the JSON
// before declaring success; safe to re-run; prints a verification report.
// The whole migration is ONE transaction (all-or-nothing). JSON files are
// NEVER modified — they stay on disk read-only as the fallback for a week
// after cutover (audit round 6 contract).
//
// Verified mapping notes (recon of src/server.ts writers, 2026-12-10):
//  • escrow slug rule reused EXACTLY as escrowPath() defines it — we read the
//    FILES the writer already laid down, so slugs are inherited, not rebuilt.
//  • catalog.delistedAt is an ISO STRING (delist endpoint writes new Date().
//    toISOString()) → converted to epoch-ms; `delisted` itself is a boolean.
//  • price_units = Math.round(priceUsd × 1e6) — priceUsd is dollars, USDC is 6-dec.
//  • intents.price_usd_listed = Math.round(listPriceUsd × 1e6) — stored in
//    µUSDC so it is comparable to price_units elsewhere. Assumption documented
//    here because the legacy shape carries no units figure.
//  • HONEST STAMP #1: legacy paid intents have NO paidAt field (the writer
//    sets only status/txHash/paidUnits) → paid rows get paid_at = migration
//    time. A LOWER BOUND, not the true payment instant. Flagged to the auditor.
//  • HONEST STAMP #2: legacy JSON has no per-edition publish timestamps for
//    superseded editions (each publish overwrites title.editionPublishedAt) →
//    non-current editions get published_at = migration time.
//  • HONEST STAMP #3: legacy JSON records no delivery/edition linkage at all
//    (the purchase path only wraps keys) → purchase deliveries are DERIVED:
//    one row per paid intent × covered title, edition = the title's CURRENT
//    edition, wrapped_at = paid_at. Matches live behavior — /api/purchase
//    wraps the CURRENT vault, so this is what buyers actually hold.
//  • editions txid: only the INITIAL publish uploads to Arweave and
//    title.arweaveTx is that e1 upload → edition 1 inherits title.arweaveTx;
//    later editions get NULL (they are local-only until backfilled).
//  • sha256 comes from each edition's vault.json → license.contentHashSha256.
//    It is a hash of the PLAINTEXT, not of the envelope file — it cannot be
//    recomputed server-side, so the assert validates provenance + format
//    (file read, 64-char lowercase hex). Missing vault/envelope files ABORT
//    the migration: loud failure beats silent corruption.
//  • beta pending codes are hashed on ingest: scrypt(code, random16hex-salt)
//    → code_hash/code_salt. Plaintext codes die with the JSON era. Salts are
//    random → beta code_hash/code_salt are not checksum-covered (documented);
//    email/status/tries are. signups map is DROPPED (documented, no table).
//  • medium: legacy intents carry no medium field → 'direct' for all. Every
//    production intent to date was a direct transfer (documented assumption).
//  • creators.json → profiles; catalog creators NOT on that list get a bare
//    profile row too (titles.creator is an FK into profiles — the DB must be
//    navigable even though the allowlist is the JSON-era source of truth).
//  • DUPLICATE derived deliveries (same title+buyer+edition via two paid
//    intents — e.g. a rebuy) collapse to ONE row: the entitlement ledger is
//    UNIQUE(title_id,buyer,edition) by design, idempotent. Logged as NOTE.
//  • CHECKSUM COVERAGE: projections cover every DETERMINISTIC mapped field.
//    Stamped-now values appear as 'STAMP' on both sides. Excluded on purpose:
//    created/updated/paid stamps already handled; random beta salts/hashes.
//  • KNOWN SCHEMA GAP (flagged, not worked around in data): strikes was
//    specced with a PK on creator but schema.sql shipped without it. The
//    migrator de-dupes via SELECT-guard anyway; adding the PK is a one-line
//    schema follow-up for the auditor to bless.
//
// Usage:  node db/migrate.mjs          (Node 24: node:sqlite)
//         FREHOLD_DATA_DIR=<dir> selects the data root (default: ../data).

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash, scryptSync, randomBytes } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { openDb, initSchema, tx, DATA_ROOT } from "./open.mjs";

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

const db = openDb();

// Schema bootstrap — re-run safe (initSchema is a plain exec of CREATE TABLEs).
const made = db
  .prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='titles'")
  .get().c;
if (made === 0) initSchema(db);

// ── load sources (missing file ⇒ empty store; the JSON era allowed gaps) ──
const P = (...seg) => resolvePath(DATA_ROOT, ...seg);
const creatorsJson = tryReadJson(P("creators.json")) ?? [];
const catalogJson = tryReadJson(P("catalog.json")) ?? { titles: [] };
const betaJson = tryReadJson(P("beta.json")) ?? { verified: [], pending: {}, signups: {} };
const paymentsJson = tryReadJson(P("payments.json")) ?? { v: 1, intents: [] };
const followsJson = tryReadJson(P("follows.json")) ?? { v: 1, accounts: {} };
const dmcaJson = tryReadJson(P("dmca-notices.json")) ?? { notices: [], strikes: {} };
const feedbackJson = tryReadJson(P("feedback.json")) ?? { v: 1, reports: [] };
const escrowDir = P("escrow");

const NOW = (() => {
  // Sticky migration epoch: stamped fields (HONEST STAMPS) must be IDENTICAL
  // across re-runs or run 2's checksum verification diverges from run 1's
  // data. Migrator-owned table — deliberately NOT in the blessed schema.sql;
  // the migrator manages it and the app never reads it.
  db.exec("CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT) STRICT;");
  const ex = db.prepare("SELECT value FROM migration_meta WHERE key='epoch'").get();
  if (ex) return Number(ex.value);
  const now = Date.now();
  db.prepare("INSERT INTO migration_meta (key, value) VALUES ('epoch', ?)").run(String(now));
  return now;
})();
const stats = {};                       // store → {inserted, skipped}
const NOTES = [];                       // WARN/NOTE lines, always printed
const bump = (s, key, ins) => {
  const st = (stats[s] ??= { inserted: 0, skipped: 0 });
  if (ins) st.inserted++; else st.skipped++;
};

// Source-side checksum projections (deterministic fields only — see header).
const src = { profiles: [], accounts: [], beta: [], titles: [], editions: [],
              intents: [], intent_titles: [], deliveries: [], follows: [],
              dmca_notices: [], strikes: [], feedback: [] };

tx(db, () => {
  // ── profiles ← creators.json + catalog creators (FK feed) ──────────────
  const insProfile = db.prepare(
    "INSERT INTO profiles (address, pen_name, bio, created_at, updated_at) VALUES (?,?,?,?,?)");
  const seenProfiles = new Set();
  const addProfile = (addrRaw) => {
    const addr = lower(addrRaw);
    if (!addr || seenProfiles.has(addr)) return;
    seenProfiles.add(addr);
    src.profiles.push(addr);
    if (db.prepare("SELECT 1 FROM profiles WHERE address=?").get(addr))
      { bump("profiles", addr, false); return; }
    insProfile.run(addr, null, null, NOW, NOW);
    bump("profiles", addr, true);
  };
  for (const c of creatorsJson) addProfile(c);
  for (const t of catalogJson.titles ?? []) addProfile(t.creatorAddress);

  // ── titles + editions ← catalog.json ──────────────────────────────────
  const insTitle = db.prepare(`INSERT INTO titles (
    title_id, creator, medium, name, blurb, price_units, current_edition,
    payout_address, resale_royalty_pct, cover_url, tracks_json, arweave_tx,
    storage_mode, edition_note, edition_published_at, delisted_at, delist_reason,
    created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insEdition = db.prepare(`INSERT INTO editions (
    title_id, n, txid, sha256, bytes, published_at, envelope_path, vault_path)
    VALUES (?,?,?,?,?,?,?,?)`);

  for (const t of catalogJson.titles ?? []) {
    const id = t.id;
    if (!id) throw new Error("catalog title without id: " + JSON.stringify(t).slice(0, 120));
    const priceUnits = Math.round(Number(t.priceUsd ?? 0) * 1e6);
    const curEd = Number.isFinite(Number(t.edition)) ? Math.trunc(Number(t.edition)) : 1;
    const delistedAt = t.delistedAt ? epoch(t.delistedAt) : null;

    src.titles.push([
      id, lower(t.creatorAddress), t.mediaType, t.title, S(t.blurb), priceUnits, curEd,
      lower(t.payoutAddress ?? t.creatorAddress), Math.max(0, Math.min(100, Number(t.resaleRoyaltyPct ?? 0))),
      S(t.coverUrl), t.tracks ? JSON.stringify(t.tracks) : "", S(t.arweaveTx),
      S(t.storageMode), S(t.editionNote),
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
        t.editionPublishedAt ? epoch(t.editionPublishedAt) : null,
                                                    // round 11: epoch-ms; Date.parse
                                                    // throws unparseable → NaN aborts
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
      const sha = vault?.license?.contentHashSha256;
      if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha))
        throw new Error(`bad contentHashSha256 in ${vaultPath}: ${String(sha).slice(0, 80)}`);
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
    price_usd_listed, eu_consent_version, eu_consent_at, created_at, expires_at,
    paid_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insIT = db.prepare("INSERT INTO intent_titles (ref, title_id, price_units) VALUES (?,?,?)");
  const insDel = db.prepare(`INSERT INTO deliveries (
    ref, source, title_id, buyer, edition, wrapped_at) VALUES (?,?,?,?,?,?)`);
  const getEdition = db.prepare("SELECT current_edition, price_units FROM titles WHERE title_id=?");
  const derivedDeliveries = new Set();      // "title|buyer|edition" idempotence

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
    // HONEST STAMP #1: legacy paid intents have no paidAt → migration time.
    const paidStamp = status === "paid" ? (it.paidAt ? epoch(it.paidAt) : NOW) : null;
    const consent = it.euConsent ?? null;
    const listed = it.listPriceUsd != null ? Math.round(Number(it.listPriceUsd) * 1e6) : null;

    src.intents.push([ref, buyer, it.chainId, S(it.usdc), "direct", status, S(txid),
      S(paidUnits), S(it.collectionId), S(it.bundlePct), lower(it.creatorPayoutAddress),
      lower(it.feeDestination), it.feeBps, totalUnits, S(listed),
      S(consent?.version), consent ? epoch(consent.at) : "",
      epoch(it.createdAt), epoch(it.expiresAt), paidStamp == null ? "" : (paidStamp === NOW ? "STAMP" : paidStamp),
    ].join("|"));

    if (db.prepare("SELECT 1 FROM intents WHERE ref=?").get(ref)) { bump("intents", ref, false); }
    else {
      insIntent.run(
        ref, buyer, num(it.chainId, "chainId"), String(it.usdc), "direct", status,
        txid, paidUnits, it.collectionId ?? null, it.bundlePct ?? null,
        lower(it.creatorPayoutAddress), lower(it.feeDestination),
        Math.trunc(Number(it.feeBps)), totalUnits, listed,
        consent?.version ?? null, consent ? epoch(consent.at) : null,
        epoch(it.createdAt), epoch(it.expiresAt), paidStamp);
      bump("intents", ref, true);
    }

    // intent_titles: SNAPSHOT from recorded perTitle where present; otherwise
    // recomputed from the title's CURRENT price (post-hoc — logged as such).
    const perTitle = Array.isArray(it.perTitle) ? it.perTitle : [];
    const seenIT = new Set(perTitle.map((x) => x.titleId));
    for (const li of perTitle) {
      const dbTitle = getEdition.get(li.titleId);
      const snap = li.creatorUnits != null
        ? Math.trunc(Number(li.creatorUnits))
        : (dbTitle ? dbTitle.price_units : null);
      if (snap == null) { NOTES.push(`WARN intent_titles missing-title ${ref} ${li.titleId}`); continue; }
      src.intent_titles.push([ref, li.titleId, snap].join("|"));
      if (db.prepare("SELECT 1 FROM intent_titles WHERE ref=? AND title_id=?").get(ref, li.titleId))
        { bump("intent_titles", `${ref}/${li.titleId}`, false); continue; }
      insIT.run(ref, li.titleId, snap);
      bump("intent_titles", `${ref}/${li.titleId}`, true);
    }
    for (const tid of it.titleIds ?? []) {
      if (seenIT.has(tid)) continue;
      const dbTitle = getEdition.get(tid);
      if (!dbTitle) { NOTES.push(`WARN intent_titles missing-title ${ref} ${tid}`); continue; }
      src.intent_titles.push([ref, tid, dbTitle.price_units].join("|"));
      if (db.prepare("SELECT 1 FROM intent_titles WHERE ref=? AND title_id=?").get(ref, tid))
        { bump("intent_titles", `${ref}/${tid}`, false); continue; }
      insIT.run(ref, tid, dbTitle.price_units);
      NOTES.push(`NOTE intent_titles recomputed (no perTitle snapshot): ${ref} ${tid}`);
      bump("intent_titles", `${ref}/${tid}`, true);
    }

    // deliveries: DERIVED (HONEST STAMP #3) — paid intents × covered titles,
    // edition = title's CURRENT edition, wrapped_at = paid_at.
    if (status === "paid") {
      for (const tid of it.titleIds ?? []) {
        const dbTitle = getEdition.get(tid);
        if (!dbTitle) { NOTES.push(`WARN deliveries missing-title ${ref} ${tid}`); continue; }
        const key = `${tid}|${buyer}|${dbTitle.current_edition}`;
        if (derivedDeliveries.has(key)) {
          NOTES.push(`NOTE deliveries duplicate derived row collapsed: ${ref} ${key}`);
          continue;                               // UNIQUE(title,buyer,edition) idempotence
        }
        derivedDeliveries.add(key);
        src.deliveries.push([ref, "purchase", tid, buyer, dbTitle.current_edition,
          paidStamp === NOW ? "STAMP" : paidStamp].join("|"));
        if (db.prepare("SELECT 1 FROM deliveries WHERE title_id=? AND buyer=? AND edition=?")
            .get(tid, buyer, dbTitle.current_edition))
          { bump("deliveries", `${ref}/${tid}`, false); continue; }
        insDel.run(ref, "purchase", tid, buyer, dbTitle.current_edition, paidStamp);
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
        throw new Error(`follow references unknown creator profile: ${creator}`);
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
    // Convert at ingest — epoch() THROWS on unparseable input, aborting the
    // migration (a notice whose clock we cannot read is a notice we cannot
    // defend). Legacy notices name no creator → noticeCreator stays NULL.
    const rcvd = epoch(n.receivedAt);                    // NaN aborts via epoch()
    const deadline = n.counterWindowEnds ? epoch(n.counterWindowEnds) : null;
    const noticeCreator = lower(n.creatorAddress);       // paper-trail col (r11);
                                                         // NULL when the legacy
                                                         // notice names no creator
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
    if (db.prepare("SELECT 1 FROM strikes WHERE creator=?").get(creator)) // PK(creator) since round 11 — guard also makes re-runs idempotent
      { bump("strikes", creator, false); continue; }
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
});

// ── verification (auditor's contract): counts + per-store checksums ───────
// DB-side projections mirror src.* EXACTLY (deterministic fields only).
// Rows stamped with migration-now read back as 'STAMP' via the ? param.
const all = (sql, ...args) => db.prepare(sql).all(...args);
const verify = [];
let fail = 0;
const check = (store, dbLines) => {
  const sHash = H(src[store]), dHash = H(dbLines.map((r) => r.join("|")));
  const ok = src[store].length === dbLines.length && sHash === dHash;
  if (!ok) fail++;
  verify.push(`[VERIFY] ${store.padEnd(14)} json=${String(src[store].length).padStart(3)} db=${String(dbLines.length).padStart(3)} checksum=${ok ? "OK" : `MISMATCH src=${sHash} db=${dHash}`}`);
};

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
  COALESCE(storage_mode,'') sm, COALESCE(edition_note,'') en, COALESCE(edition_published_at,'') ep,
  COALESCE(CAST(delisted_at AS TEXT),'') da, COALESCE(delist_reason,'') dr FROM titles`)
  .map((r) => [r.title_id, r.creator, r.medium, r.name, r.b, r.price_units, r.current_edition,
    r.payout_address, r.resale_royalty_pct, r.cu, r.tj, r.ax, r.sm, r.en, r.ep, r.da, r.dr]));
check("editions", all(`SELECT title_id, n, COALESCE(txid,'') tx, sha256, envelope_path, vault_path,
  CASE WHEN published_at = ? THEN 'STAMP' ELSE CAST(published_at AS TEXT) END pa FROM editions`, NOW)
  .map((r) => [r.title_id, r.n, r.tx, r.sha256, r.envelope_path, r.vault_path, r.pa]));
check("intents", all(`SELECT ref, buyer, chain_id, usdc, medium, status, COALESCE(txid,'') tx,
  COALESCE(CAST(paid_units AS TEXT),'') pu, COALESCE(collection_id,'') ci,
  COALESCE(CAST(bundle_pct AS TEXT),'') bp, creator_payout, fee_destination, fee_bps,
  total_units, COALESCE(CAST(price_usd_listed AS TEXT),'') pl, COALESCE(eu_consent_version,'') cv,
  COALESCE(CAST(eu_consent_at AS TEXT),'') ca, created_at, expires_at,
  CASE WHEN paid_at = ? THEN 'STAMP' WHEN paid_at IS NULL THEN '' ELSE CAST(paid_at AS TEXT) END pa
  FROM intents`, NOW)
  .map((r) => [r.ref, r.buyer, r.chain_id, r.usdc, r.medium, r.status, r.tx, r.pu, r.ci, r.bp,
    r.creator_payout, r.fee_destination, r.fee_bps, r.total_units, r.pl, r.cv, r.ca,
    r.created_at, r.expires_at, r.pa]));
check("intent_titles", all("SELECT ref, title_id, price_units FROM intent_titles")
  .map((r) => [r.ref, r.title_id, r.price_units]));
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

// ── report ────────────────────────────────────────────────────────────────
let totalIns = 0, totalSkip = 0;
for (const [store, s] of Object.entries(stats)) {
  console.log(`[MIGRATE] ${store.padEnd(14)} inserted=${s.inserted} skipped=${s.skipped}`);
  totalIns += s.inserted; totalSkip += s.skipped;
}
console.log(`[MIGRATE] TOTAL inserted=${totalIns} skipped=${totalSkip}`);
for (const n of NOTES) console.log("[NOTE]", n);
console.log(verify.join("\n"));
if (fail) { console.error(`[VERIFY] FAILURES: ${fail}`); process.exit(1); }
console.log(`[VERIFY] ALL ${verify.length} STORES PASS (data root: ${DATA_ROOT})`);
db.close();
