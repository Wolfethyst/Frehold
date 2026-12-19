// store.ts — THE SQLite store layer (round-14 cutover).
// Every JSON helper in server.ts maps to one function here. node:sqlite is
// synchronous; at Frehold's traffic scale the longest query is microseconds.
//
// 2b contract: reads return the JSON-era shapes the route handlers already
// speak; writes become specific store calls. Catalog rows are synthesized
// titles ⋈ current-edition (envelope/vault FS pointers live in editions).

import { DatabaseSync } from "node:sqlite";
import { scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname as dirOf, resolve as resolvePath, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";

// ── bootstrap ─────────────────────────────────────────────────────
// DB open + schema init are INLINED here (formerly shared with the migrator
// via db/open.mjs). Reasons: (1) vite's vitest transform mangles the
// node:sqlite import when db/ is pulled into the server's graph — loading it
// through node itself was the config fight that lost to inlining; (2) the
// prod Docker image ships src/ but never shipped db/, so a bundle-time
// relative import would 404 in the image no matter how it was phrased.
// The migrator keeps its own copy of these four lines of pragmas — they are
// CONTRACT, commented identically in both places.
const DATA_ROOT: string =
  process.env.FREHOLD_DATA_DIR ?? resolvePath(dirOf(fileURLToPath(import.meta.url)), "../data");
const DB_PATH = resolvePath(DATA_ROOT, "frehold.db");

const db: DatabaseSync = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");
// bootstrap: a virgin data dir gets the schema; a populated DB is the
// migrator's product (or a prior boot) — leave it alone.
{
  const hasTitles = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='titles'").get() as { c: number };
  if (!hasTitles.c) {
    // schema.sql lives in db/ in the repo; in the esbuild bundle the relative
    // climb from src/ still reaches it if db/ is shipped (see Dockerfile note).
    const schemaPath = resolvePath(dirOf(fileURLToPath(import.meta.url)), "../db/schema.sql");
    db.exec(readFileSync(schemaPath, "utf8"));
  }
}

// ── tiny SQL helpers ───────────────────────────────────────────────
const all = (sql: string, ...args: any[]): any[] => db.prepare(sql).all(...args) as any[];
const get = (sql: string, ...args: any[]): any | undefined => db.prepare(sql).get(...args) ?? undefined;
const run = (sql: string, ...args: any[]): void => { db.prepare(sql).run(...args); };
const NOW = () => Date.now();

// ── catalog ───────────────────────────────────────────────────────
export interface CatalogTitle {
  id: string; title: string; blurb?: string; priceUsd: number;
  creatorAddress: string; creatorName?: string; mediaType: string;
  arweaveTx?: string; storageMode?: string; coverUrl?: string;
  publishedAt?: number; editionNote?: string; editionPublishedAt?: string;
  delistedAt?: number; delistReason?: string; currentEdition?: number;
  [k: string]: any;
}

// Delisted titles INCLUDED (delisted:true) — ops delist/undelist must find
// them; every public route filters on t.delisted exactly as before.
export function catalogGet(): { titles: CatalogTitle[] } {
  const rows = all(
    `SELECT t.title_id, t.name, t.blurb, t.price_units, t.creator, t.medium,
       t.arweave_tx, t.storage_mode, t.cover_url, t.published_at,
       t.edition_note, t.edition_published_at, t.delisted_at, t.delist_reason,
       t.current_edition, t.payout_address, t.resale_royalty_pct, t.tracks_json,
       t.created_at,
       u.name AS creator_name, p.pen_name,
       e.envelope_path, e.vault_path
     FROM titles t
       LEFT JOIN usernames u ON u.address = t.creator
       LEFT JOIN profiles p ON p.address = t.creator
       LEFT JOIN editions e ON e.title_id = t.title_id AND e.n = t.current_edition
     ORDER BY t.created_at DESC`);
  return {
    titles: rows.map((r: any) => ({
      id: r.title_id, title: r.name, blurb: r.blurb ?? undefined,
      priceUsd: r.price_units / 1e6,
      creatorAddress: r.creator,
      creatorName: r.creator_name ?? r.pen_name ?? undefined,
      mediaType: r.medium, arweaveTx: r.arweave_tx ?? null,
      storageMode: r.storage_mode ?? null, coverUrl: r.cover_url ?? null,
      publishedAt: r.published_at ?? undefined,
      editionNote: r.edition_note ?? undefined,
      editionPublishedAt: r.edition_published_at ? new Date(r.edition_published_at).toISOString() : undefined,
      delisted: r.delisted_at != null,
      delistedAt: r.delisted_at ?? undefined, delistReason: r.delist_reason ?? undefined,
      currentEdition: r.current_edition,
      payoutAddress: r.payout_address ?? undefined,
      resaleRoyaltyPct: r.resale_royalty_pct ?? 0,
      tracks: r.tracks_json ? JSON.parse(r.tracks_json) : undefined,
      envelopePath: r.envelope_path ?? undefined,
      vaultPath: r.vault_path ?? undefined,
    })),
  };
}

export function catalogTitle(id: string): CatalogTitle | undefined {
  return catalogGet().titles.find((t) => t.id === id);
}

export function catalogUpsertTitle(t: CatalogTitle, creator: string): void {
  // FK: titles.creator → profiles. Legacy writers could publish before a
  // profile existed (creators.json was the allowlist); the DB-era allowlist
  // IS profiles, so ensure the row (empty profile beats a publish abort).
  const a = creator.toLowerCase();
  if (!get(`SELECT 1 AS x FROM profiles WHERE address=?`, a))
    run(`INSERT INTO profiles (address, pen_name, bio, created_at, updated_at) VALUES (?,?,?,?,?)`,
      a, null, null, NOW(), NOW());
  run(
    `INSERT INTO titles (title_id, creator, medium, name, blurb, price_units,
       current_edition, payout_address, resale_royalty_pct, cover_url, arweave_tx,
       storage_mode, tracks_json, edition_note, edition_published_at, delisted_at, delist_reason,
       published_at, edit_allowance, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,3,?,?)
     ON CONFLICT(title_id) DO UPDATE SET
       creator=titles.creator, -- ownership is IMMUTABLE through the upsert
       medium=excluded.medium, name=excluded.name, blurb=excluded.blurb,
       price_units=excluded.price_units, current_edition=excluded.current_edition,
       payout_address=excluded.payout_address, resale_royalty_pct=excluded.resale_royalty_pct,
       cover_url=excluded.cover_url, arweave_tx=excluded.arweave_tx,
       storage_mode=excluded.storage_mode, tracks_json=excluded.tracks_json,
       edition_note=excluded.edition_note,
       edition_published_at=excluded.edition_published_at,
       delisted_at=excluded.delisted_at, delist_reason=excluded.delist_reason,
       updated_at=excluded.updated_at
     WHERE titles.title_id = excluded.title_id`,
    t.id, a, t.mediaType, t.title, t.blurb ?? null,
    Math.round((t.priceUsd ?? 0) * 1e6), t.currentEdition ?? 1,
    (t.payoutAddress ?? a).toLowerCase(), t.resaleRoyaltyPct ?? 0,
    t.coverUrl ?? null, t.arweaveTx ?? null, t.storageMode ?? "local",
    t.tracks ? JSON.stringify(t.tracks) : null,
    t.editionNote ?? null,
    t.editionPublishedAt ? Date.parse(t.editionPublishedAt) : null,
    t.delistedAt ?? null, t.delistReason ?? null,
    t.publishedAt ?? NOW(), NOW(), NOW(),
  );
}

export function titleDelist(id: string, reason: string | null): boolean {
  const res = db.prepare(
    `UPDATE titles SET delisted_at=?, delist_reason=? WHERE title_id=? AND delisted_at IS NULL`
  ).run(NOW(), reason, id) as any;
  return Number(res.changes ?? 0) > 0;
}

export function titleUndelist(id: string): boolean {
  const res = db.prepare(
    `UPDATE titles SET delisted_at=NULL, delist_reason=NULL WHERE title_id=? AND delisted_at IS NOT NULL`
  ).run(id) as any;
  return Number(res.changes ?? 0) > 0;
}

export function catalogRemove(id: string): void {
  run("DELETE FROM titles WHERE title_id=?", id);
}

// ── beta ───────────────────────────────────────────────────────────
// One row per email carries BOTH states: a pending hashed code (code_hash not
// null) and/or verified_at. JSON-era pending{} and verified[] merged; a
// verified email can still receive a rotation code without losing verified_at.
const BETA_CODE_TTL_MS = 30 * 60 * 1000;
const BETA_MAX_TRIES = 5;

export function betaCodeIssue(email: string, code: string): void {
  const e = email.toLowerCase().trim();
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(code, salt, 64).toString("hex");
  run(`INSERT INTO beta_emails (email, code_hash, code_salt, code_ts, tries, verified_at)
       VALUES (?,?,?,?,0,NULL)
       ON CONFLICT(email) DO UPDATE SET code_hash=excluded.code_hash,
         code_salt=excluded.code_salt, code_ts=excluded.code_ts, tries=0`,
    e, hash, salt, NOW());
}

export function betaVerified(email: string): boolean {
  return !!get(`SELECT verified_at FROM beta_emails WHERE email=? AND verified_at IS NOT NULL`,
    (email ?? "").toLowerCase().trim());
}

export function betaVerifiedAdd(email: string): boolean {
  const e = (email ?? "").toLowerCase().trim();
  db.prepare(
    `INSERT INTO beta_emails (email, verified_at) VALUES (?,?)
     ON CONFLICT(email) DO UPDATE SET verified_at=COALESCE(beta_emails.verified_at, excluded.verified_at)`
  ).run(e, NOW());
  return true;
}

// Result enum for the consume paths: routes map these to their HTTP shapes.
export function betaConsumeCode(email: string, code: string): "ok" | "none" | "expired" | "locked" | "wrong" {
  const e = (email ?? "").toLowerCase().trim();
  const row = get(`SELECT code_hash, code_salt, code_ts, tries FROM beta_emails WHERE email=?`, e);
  if (!row?.code_hash) return "none";
  if (Date.now() - row.code_ts > BETA_CODE_TTL_MS) {
    run(`UPDATE beta_emails SET code_hash=NULL, code_salt=NULL WHERE email=?`, e);
    return "expired";
  }
  // Compare in constant time (audit small-item: string !== on hex is the
  // habit the auditor wants kept; the hash compare is the right granularity —
  // scrypt output, never the code itself — but equal-length buffer compare
  // removes the timing channel on the hex digest).
  const expect = scryptSync(String(code ?? ""), row.code_salt, 64);
  const stored = Buffer.from(row.code_hash ?? "", "hex");
  const matched = stored.length === expect.length && timingSafeEqual(expect, stored);
  if (!matched) {
    if (row.tries + 1 >= BETA_MAX_TRIES) {
      // hard lock: force a fresh code, no brute-forcing
      run(`UPDATE beta_emails SET code_hash=NULL, code_salt=NULL, tries=? WHERE email=?`, row.tries + 1, e);
      return "locked";
    }
    run(`UPDATE beta_emails SET tries=tries+1 WHERE email=?`, e);
    return "wrong";
  }
  run(`UPDATE beta_emails SET verified_at=COALESCE(verified_at, ?), code_hash=NULL, code_salt=NULL WHERE email=?`,
    NOW(), e);
  return "ok";
}

export function betaPendingDelete(email: string): void {
  run(`UPDATE beta_emails SET code_hash=NULL, code_salt=NULL WHERE email=?`,
    (email ?? "").toLowerCase().trim());
}

export function betaPendingInfo(email: string): { code_ts: number; tries: number } | undefined {
  const r = get(`SELECT code_ts, tries FROM beta_emails WHERE email=? AND code_hash IS NOT NULL`,
    (email ?? "").toLowerCase().trim());
  return r ? { code_ts: r.code_ts, tries: r.tries } : undefined;
}

export function betaPendingList(): Record<string, { code_ts: number; tries: number }> {
  const rows = all(`SELECT email, code_ts, tries FROM beta_emails WHERE code_hash IS NOT NULL`);
  const out: Record<string, any> = {};
  for (const r of rows) out[r.email] = { code_ts: r.code_ts, tries: r.tries };
  return out;
}

// ── accounts/escrow ───────────────────────────────────────────────
export function accountGet(email: string) {
  return get(
    `SELECT email, blob, check_string, pin_verifier_hash, pin_salt, created_at, updated_at
     FROM accounts WHERE email=? COLLATE NOCASE`, email);
}

export function accountPut(email: string, blob: string, checkString: string,
    pinVerifierHash: string | null, pinSalt: string | null): void {
  run(
    `INSERT INTO accounts (email, blob, check_string, pin_verifier_hash, pin_salt, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(email) DO UPDATE SET blob=excluded.blob, check_string=excluded.check_string,
       pin_verifier_hash=excluded.pin_verifier_hash, pin_salt=excluded.pin_salt,
       updated_at=excluded.updated_at`,
    email, blob, checkString, pinVerifierHash, pinSalt, NOW(), NOW(),
  );
}

// ── profiles ────────────────────────────────────────────────────
export function profileUpsert(address: string, name: string | null, tagline: string | null, linksJson?: string | null): void {
  const a = address.toLowerCase();
  run(
    `INSERT INTO profiles (address, pen_name, bio, links_json, created_at, updated_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(address) DO UPDATE SET pen_name=excluded.pen_name, bio=excluded.bio,
       links_json=COALESCE(excluded.links_json, profiles.links_json), updated_at=excluded.updated_at`,
    a, name, tagline, linksJson ?? null, NOW(), NOW(),
  );
}

export function profileGet(address: string) {
  return get(`SELECT address, pen_name, bio, links_json, created_at, updated_at FROM profiles WHERE address=?`,
    address.toLowerCase());
}

export function profilesList(): { address: string; pen_name: string | null; bio: string | null }[] {
  return all(`SELECT address, pen_name, bio FROM profiles ORDER BY created_at ASC`);
}

// ── names ────────────────────────────────────────────────────────
export function userName(address: string): string | null {
  return get(`SELECT name FROM usernames WHERE address=?`, address.toLowerCase())?.name ?? null;
}

export function userNameClaim(address: string, name: string, role?: string): { ok: boolean; error?: string } {
  const a = address.toLowerCase();
  const nm = name.trim();
  if (!nm || nm.length > 60) return { ok: false, error: "invalid name" };
  const mine = userName(a);
  if (mine && mine !== nm) return { ok: false, error: "already set for this account" };
  const taken = get(`SELECT address FROM usernames WHERE name=? COLLATE NOCASE AND address<>?`, nm, a);
  if (taken) return { ok: false, error: "taken by another account" };
  const roleV = ["buyer", "creator", "both"].includes(role ?? "") ? role : null;
  // FK discipline (round-14 audit): follows.creator → profiles.address, so a
  // profile row must exist before the account follows anyone. Onboarding's
  // only profiles-writing hook is the username claim — creating the profile
  // HERE (success path only) is what keeps first-follow from 500ing on a
  // fresh account. Empty pen_name: the display name lives in usernames;
  // profiles is identity infrastructure (allowlist + FK target).
  if (!get(`SELECT 1 AS x FROM profiles WHERE address=?`, a))
    run(`INSERT INTO profiles (address, pen_name, bio, created_at, updated_at) VALUES (?,?,?,?,?)`,
      a, null, null, NOW(), NOW());
  run(`INSERT INTO usernames (address, name, role, claimed_at, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(address) DO NOTHING`,
    a, nm, roleV, NOW(), NOW());
  return { ok: true };
}

// ── follows ──────────────────────────────────────────────────────
export function followsFor(follower: string) {
  return all(`SELECT creator, label, followed_at FROM follows WHERE follower=? ORDER BY followed_at DESC`,
    follower.toLowerCase());
}

export function followToggle(follower: string, creator: string, label?: string): boolean {
  const f = follower.toLowerCase(), c = creator.toLowerCase();
  const existing = get(`SELECT 1 AS x FROM follows WHERE follower=? AND creator=?`, f, c);
  if (existing) { run(`DELETE FROM follows WHERE follower=? AND creator=?`, f, c); return false; }
  run(`INSERT INTO follows (follower, label, creator, followed_at) VALUES (?,?,?,?)`, f, label ?? null, c, NOW());
  return true;
}

// ── payments (round 14 part 2a + 2b read adapter) ────────────────
// Reads return the JSON-era intent shape every route handler already speaks.
// NOTE on shapes: id=ref, buyerAddress=buyer, txHash=txid, priceUsd derived
// from price_usd_listed (stored in CENTS at create; /100 on read — the CSV
// export divides by 100, matching the live per-title convention).

function intentRowAsJson(r: any, perTitle: any[]): any {
  return {
    id: r.ref,
    titleIds: perTitle.map((p) => p.titleId),
    collectionId: r.collection_id ?? null,
    bundlePct: r.bundle_pct ?? 0,
    title: perTitle.length === 1 ? (perTitle[0].title ?? perTitle[0].titleId)
      : perTitle.length + " titles",
    chainId: r.chain_id,
    usdc: r.usdc,
    buyerAddress: r.buyer,
    creatorPayoutAddress: r.creator_payout,
    feeDestination: r.fee_destination,
    feeBps: r.fee_bps,
    creatorAmountUnits: String(r.creator_amount_units),
    feeAmountUnits: String(r.fee_amount_units),
    totalUnits: String(r.total_units),
    priceUsd: r.price_usd_listed != null ? r.price_usd_listed / 100 : undefined,
    perTitle,
    status: r.status,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    txHash: r.txid ?? null,
    paidUnits: r.paid_units != null ? String(r.paid_units) : null,
    relayedBy: r.medium === "gasless" ? "gasless" : undefined,
    medium: r.medium,
    euConsent: r.eu_consent_version
      ? { version: r.eu_consent_version, at: r.eu_consent_at ? new Date(r.eu_consent_at).toISOString() : null }
      : null,
  };
}

function loadPerTitles(refs: string[]): Map<string, any[]> {
  if (!refs.length) return new Map();
  const qs = refs.map(() => "?").join(",");
  const rows = all(
    `SELECT it.ref, it.title_id, it.creator_units, t.name AS title_name, t.creator AS title_creator,
       t.price_units AS title_price_units
     FROM intent_titles it LEFT JOIN titles t ON t.title_id = it.title_id
     WHERE it.ref IN (${qs})`, ...refs);
  const map = new Map<string, any[]>();
  for (const r of rows) {
    const arr = map.get(r.ref) ?? [];
    arr.push({
      titleId: r.title_id, title: r.title_name ?? r.title_id,
      creatorUnits: String(r.creator_units),
      creatorAddress: r.title_creator ?? null,
      // titles.price_units is µUSDC (6-dec) — /1e6 (audit 2026-12-19: the
      // /100 here inflated every perTitle line 10,000x; intent-level
      // price_usd_listed really IS cents, that divide stays as-is).
      priceUsd: r.title_price_units != null ? r.title_price_units / 1e6 : 0,
    });
    map.set(r.ref, arr);
  }
  return map;
}

export function paymentIntentGetJson(ref: string): any | undefined {
  const r = get(`SELECT * FROM intents WHERE ref=?`, ref);
  if (!r) return undefined;
  return intentRowAsJson(r, loadPerTitles([ref]).get(ref) ?? []);
}

// The full ledger, JSON-shaped (earnings + revenue + ops read this).
export function paymentsLedgerJson(): { v: 1; intents: any[] } {
  const rows = all(`SELECT * FROM intents ORDER BY created_at DESC`);
  const per = loadPerTitles(rows.map((r: any) => r.ref));
  return { v: 1, intents: rows.map((r: any) => intentRowAsJson(r, per.get(r.ref) ?? [])) };
}

export function paymentIntentCreate(intent: {
  ref: string; buyer: string; chainId: number; usdc: string; medium: string;
  totalUnits: number; creatorPayout: string; feeDestination: string; feeBps: number;
  creatorAmountUnits: number; feeAmountUnits: number; collectionId?: string | null;
  bundlePct?: number | null; expiresAt: number; lineItems: { titleId: string; creatorUnits: number }[];
  priceUsdListedCents?: number | null; euConsentVersion?: string | null;
}): void {
  // schema columns (verified): ref, buyer, chain_id, usdc, medium, status, txid,
  // paid_units, collection_id, bundle_pct, creator_payout, fee_destination,
  // fee_bps, creator_amount_units, fee_amount_units, total_units,
  // price_usd_listed, eu_consent_version, eu_consent_at, created_at, expires_at, paid_at
  run(
    `INSERT INTO intents (ref, buyer, chain_id, usdc, medium, status,
       collection_id, bundle_pct, creator_payout, fee_destination, fee_bps,
       creator_amount_units, fee_amount_units, total_units, price_usd_listed,
       eu_consent_version, eu_consent_at, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    intent.ref, intent.buyer.toLowerCase(), intent.chainId, intent.usdc,
    intent.medium, "pending", intent.collectionId ?? null, intent.bundlePct ?? null,
    intent.creatorPayout.toLowerCase(), intent.feeDestination.toLowerCase(), intent.feeBps,
    intent.creatorAmountUnits, intent.feeAmountUnits, intent.totalUnits,
    intent.priceUsdListedCents ?? null,
    intent.euConsentVersion ?? null,
    intent.euConsentVersion ? NOW() : null,
    NOW(), intent.expiresAt,
  );
  for (const li of intent.lineItems) {
    run(`INSERT INTO intent_titles (ref, title_id, creator_units) VALUES (?,?,?)`,
      intent.ref, li.titleId, li.creatorUnits);
  }
}

export function paymentIntentExpire(ref: string): boolean {
  const res = db.prepare(`UPDATE intents SET status='expired' WHERE ref=? AND status='pending'`).run(ref) as any;
  return Number(res.changes ?? 0) > 0;
}

export function paymentIntentMarkPaid(ref: string, txHash: string, paidUnits: number): void {
  run(`UPDATE intents SET status='paid', txid=?, paid_units=?, paid_at=? WHERE ref=?`,
    txHash.toLowerCase(), paidUnits, NOW(), ref);
}

export function paymentIntentMarkRelayed(ref: string): void {
  run(`UPDATE intents SET medium='gasless' WHERE ref=?`, ref);
}

export function paymentIntentExpireStale(): number {
  const res = db.prepare(`UPDATE intents SET status='expired'
    WHERE status='pending' AND expires_at < ?`).run(NOW()) as any;
  return Number(res.changes ?? 0);
}

export function paymentsCount(): number {
  return (get(`SELECT count(*) c FROM intents`) as any).c;
}

// ── deliveries (the entitlement ledger) ──────────────────────
export function deliveriesForBuyer(buyer: string): any[] {
  return all(`SELECT d.*, i.usdc, i.paid_units FROM deliveries d
    LEFT JOIN intents i ON i.ref = d.ref
    WHERE d.buyer=? ORDER BY d.wrapped_at DESC`, buyer.toLowerCase());
}

export function deliveryHas(buyer: string, titleId: string, edition: number): boolean {
  return !!get(`SELECT 1 AS x FROM deliveries WHERE buyer=? AND title_id=? AND edition=?`,
    buyer.toLowerCase(), titleId, edition);
}

export function deliveryInsert(buyer: string, titleId: string, edition: number, ref: string | null, source: string): void {
  run(`INSERT OR IGNORE INTO deliveries (ref, source, title_id, buyer, edition, wrapped_at)
       VALUES (?,?,?,?,?,?)`, ref, source, titleId, buyer.toLowerCase(), edition, NOW());
}

// ── feedback ────────────────────────────────────────────────
export function feedbackCountRecent(key: string, sinceMs: number): number {
  return (get(`SELECT count(*) c FROM feedback WHERE key=? AND created_at > ?`, key, sinceMs) as any).c;
}

export function feedbackAdd(kind: string | null, text: string, from: string | null, throttleKey: string | null): string {
  const id = `fb-${NOW().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  run(`INSERT INTO feedback (id, kind, body, from_addr, status, key, created_at)
       VALUES (?,?,?,?, 'new', ?, ?)`,
    id, kind, text, from?.toLowerCase() ?? null, throttleKey, NOW());
  return id;
}

export function feedbackList(): any[] {
  return all(`SELECT id, kind, body, from_addr, status, key, created_at FROM feedback
    ORDER BY created_at DESC`);
}

export function feedbackSetStatus(id: string, status: "resolved" | "dismissed" | "new"): boolean {
  const res = db.prepare(`UPDATE feedback SET status=? WHERE id=?`).run(status, id) as any;
  return Number(res.changes ?? 0) > 0;
}

// ── dmca & strikes ──────────────────────────────────────────
export function dmcaAdd(notice: {
  id: string; titleId?: string | null; creator?: string | null;
  complainantEmail?: string | null; noticeText: string;
  receivedAt: number; counterDeadline?: number | null; action?: string;
}): void {
  run(`INSERT INTO dmca_notices (id, title_id, creator, complainant_email, notice_text,
       received_at, counter_deadline, action) VALUES (?,?,?,?,?,?,?,?)`,
    notice.id, notice.titleId ?? null, notice.creator?.toLowerCase() ?? null,
    notice.complainantEmail ?? null, notice.noticeText, notice.receivedAt,
    notice.counterDeadline ?? null, notice.action ?? "delisted");
}

export function dmcaList(): any[] {
  return all(`SELECT * FROM dmca_notices ORDER BY received_at DESC`);
}

export function strikeGet(creator: string): number {
  return get<{ count: number }>(`SELECT count FROM strikes WHERE creator=?`,
    creator.toLowerCase())?.count ?? 0;
}

export function strikeIncrement(creator: string): void {
  const c = creator.toLowerCase();
  const existing = get(`SELECT 1 AS x FROM strikes WHERE creator=?`, c);
  if (existing) run(`UPDATE strikes SET count = count + 1, updated_at=? WHERE creator=?`, NOW(), c);
  else run(`INSERT INTO strikes (creator, count, updated_at) VALUES (?,1,?)`, c, NOW());
}

// ── editions ────────────────────────────────────────────────
export function editionsForTitle(titleId: string): any[] {
  return all(`SELECT * FROM editions WHERE title_id=? ORDER BY n DESC`, titleId);
}

export function editionInsert(row: {
  titleId: string; n: number; txid?: string | null; sha256: string; bytes?: number | null;
  note?: string | null; publishedAt: number; envelopePath: string; vaultPath: string;
}): void {
  run(`INSERT OR REPLACE INTO editions (title_id, n, txid, sha256, bytes, note, published_at,
       envelope_path, vault_path) VALUES (?,?,?,?,?,?,?,?,?)`,
    row.titleId, row.n, row.txid ?? null, row.sha256, row.bytes ?? null,
    row.note ?? null, row.publishedAt, row.envelopePath, row.vaultPath);
}

// ── ops views (dashboard reads; reads only, writes go through
//    the specific section fns above) ─────────────────────────
export function opsOverview(): any {
  const titles = all(`SELECT title_id, name, creator, price_units, current_edition, delisted_at, delist_reason FROM titles`);
  const signups = all(`SELECT email, name, role, status, referred_by, created_at FROM beta_signups ORDER BY created_at DESC`);
  const verified = all(`SELECT email, verified_at FROM beta_emails WHERE verified_at IS NOT NULL`);
  const pending = all(`SELECT email, code_ts, tries FROM beta_emails WHERE code_hash IS NOT NULL`);
  const intents = all(`SELECT ref, buyer, status, total_units, created_at, paid_at FROM intents ORDER BY created_at DESC LIMIT 200`);
  return { titles, signups, verified, pending, intents };
}

// ── signup pipeline (ops approve/deny) ──────────────────────
export function signupAdd(email: string, penName: string | null, role: string | null, referredBy?: string | null): void {
  const roleV = ["buyer", "creator", "both"].includes(role ?? "") ? role : null;
  run(`INSERT INTO beta_signups (email, name, role, status, referred_by, created_at)
       VALUES (?,?,?,'pending',?,?)
       ON CONFLICT(email) DO NOTHING`,
    email.toLowerCase(), penName, roleV, referredBy ?? null, NOW());
}

export function signupGet(email: string): any | undefined {
  return get(`SELECT email, name, role, status, referred_by, created_at FROM beta_signups WHERE email=?`,
    email.toLowerCase());
}

export function signupSetStatus(email: string, status: "pending" | "approved" | "denied"): void {
  run(`UPDATE beta_signups SET status=? WHERE email=?`, status, email.toLowerCase());
}

export function signupApproveToCreator(email: string, address: string): void {
  // approval = profile row (the SQLite-era allowlist) + username availability;
  // the ops flow approves a signup INTO a creator by address.
  const a = address.toLowerCase();
  const nameRow = get(`SELECT name FROM beta_signups WHERE email=?`, email.toLowerCase());
  if (!get(`SELECT 1 AS x FROM profiles WHERE address=?`, a))
    run(`INSERT INTO profiles (address, pen_name, bio, created_at, updated_at) VALUES (?,?,?,?,?)`,
      a, nameRow?.name ?? null, null, NOW(), NOW());
}
