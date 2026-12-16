// store.ts — THE SQLite store layer (round-14 cutover).
// Every JSON helper in server.ts maps to one function here. node:sqlite is
// synchronous; at Frehold's traffic scale the longest query is microseconds.
//
// This v1 covers the highest-frequency JSON touchpoints cleanly. It is a
// STARTING SLAB: server.ts conversion proceeds store-by-store against it,
// extending per-store sections as endpoints demand (per the cutover plan).
// Keeping it small means each endpoint conversion is a small reviewable diff.

import { DatabaseSync } from "node:sqlite";
import { scryptSync } from "node:crypto";

// ── bootstrap ─────────────────────────────────────────────────────
// db/open.mjs is migrator-shared ESM; a plain relative import works under
// tsx dev AND the esbuild bundle (verified layout: db/ ships alongside src/).
import { openDb as openDbRaw, initSchema, DATA_ROOT as DATA_ROOT_RAW } from "../db/open.mjs";

const DATA_ROOT: string = (DATA_ROOT_RAW as unknown as string) || process.env.FREHOLD_DATA_DIR || "/data";
const db: DatabaseSync = (openDbRaw() as unknown as DatabaseSync);
// bootstrap: a virgin data dir gets the schema; a populated DB is the
// migrator's product (or a prior boot) — leave it alone.
{
  const hasTitles = db.prepare("SELECT count(*) c FROM sqlite_master WHERE type='table' AND name='titles'").get() as { c: number };
  if (!hasTitles.c) initSchema(db as any);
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

export function catalogGet(): { titles: CatalogTitle[] } {
  const rows = all(
    `SELECT t.title_id, t.name, t.blurb, t.price_units, t.creator, t.medium,
       t.arweave_tx, t.storage_mode, t.cover_url, t.published_at,
       t.edition_note, t.edition_published_at, t.delisted_at, t.delist_reason,
       t.current_edition, u.name AS creator_name
     FROM titles t LEFT JOIN usernames u ON u.address = t.creator
     WHERE t.delisted_at IS NULL ORDER BY t.created_at DESC`);
  return {
    titles: rows.map((r: any) => ({
      id: r.title_id, title: r.name, blurb: r.blurb ?? undefined,
      priceUsd: r.price_units / 1e6,
      creatorAddress: r.creator, creatorName: r.creator_name ?? undefined,
      mediaType: r.medium, arweaveTx: r.arweave_tx ?? undefined,
      storageMode: r.storage_mode ?? undefined, coverUrl: r.cover_url ?? undefined,
      publishedAt: r.published_at ?? undefined,
      editionNote: r.edition_note ?? undefined,
      editionPublishedAt: r.edition_published_at ? new Date(r.edition_published_at).toISOString() : undefined,
      delistedAt: r.delisted_at ?? undefined, delistReason: r.delist_reason ?? undefined,
      currentEdition: r.current_edition,
    })),
  };
}

export function catalogTitle(id: string): CatalogTitle | undefined {
  return catalogGet().titles.find((t) => t.id === id);
}

export function catalogUpsertTitle(t: CatalogTitle, creator: string): void {
  run(
    `INSERT INTO titles (title_id, creator, medium, name, blurb, price_units,
       current_edition, payout_address, resale_royalty_pct, cover_url, arweave_tx,
       storage_mode, edition_note, edition_published_at, delisted_at, delist_reason,
       published_at, edit_allowance, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,3,?,?)
     ON CONFLICT(title_id) DO UPDATE SET
       medium=excluded.medium, name=excluded.name, blurb=excluded.blurb,
       price_units=excluded.price_units, current_edition=excluded.current_edition,
       payout_address=excluded.payout_address, resale_royalty_pct=excluded.resale_royalty_pct,
       cover_url=excluded.cover_url, arweave_tx=excluded.arweave_tx,
       storage_mode=excluded.storage_mode, edition_note=excluded.edition_note,
       edition_published_at=excluded.edition_published_at,
       delisted_at=excluded.delisted_at, delist_reason=excluded.delist_reason,
       edit_allowance=excluded.edit_allowance, updated_at=excluded.updated_at
     WHERE titles.title_id = excluded.title_id`,
    t.id, creator, t.mediaType, t.title, t.blurb ?? null,
    Math.round((t.priceUsd ?? 0) * 1e6), t.currentEdition ?? 1,
    t.payoutAddress ?? creator, t.resaleRoyaltyPct ?? 0,
    t.coverUrl ?? null, t.arweaveTx ?? null, t.storageMode ?? "local",
    t.editionNote ?? null,
    t.editionPublishedAt ? Date.parse(t.editionPublishedAt) : null,
    t.delistedAt ?? null, t.delistReason ?? null,
    Date.now(), NOW(), NOW(),
  );
}

export function catalogRemove(id: string): void {
  run("DELETE FROM titles WHERE title_id=?", id);
}

// ── beta ───────────────────────────────────────────────────────────
export function betaPending(email: string) {
  return get(
    `SELECT email, code_hash, code_salt, code_ts, tries FROM beta_emails
     WHERE email=? AND verified_at IS NULL`, email.toLowerCase());
}

export function betaVerified(email: string): boolean {
  return !!get(`SELECT verified_at FROM beta_emails WHERE email=? AND verified_at IS NOT NULL`,
    email.toLowerCase());
}

export function betaConsumeCode(email: string, code: string): boolean {
  const row = betaPending(email);
  if (!row) return false;
  const expect = scryptSync(code, row.code_salt, 64).toString("hex");
  if (expect !== row.code_hash) {
    run(`UPDATE beta_emails SET tries=tries+1 WHERE email=?`, email.toLowerCase());
    return false;
  }
  run(`UPDATE beta_emails SET verified_at=? WHERE email=?`, NOW(), email.toLowerCase());
  return true;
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

// ── payments (round 14 part 2a) ──────────────────────────────────
// The JSON era stored intents as a flat payments.json array; each intent row
// carries perTitle line items that map to intent_titles. These reads return
// the JSON-shape objects the route handlers already speak (conversion is
// call-site-mechanical: read shapes unchanged, writes become store calls).

export function paymentIntentGet(ref: string): any | undefined {
  return get(`SELECT * FROM intents WHERE ref=?`, ref);
}

export function paymentIntentsForBuyer(buyer: string): any[] {
  return all(`SELECT * FROM intents WHERE buyer=? ORDER BY created_at DESC`, buyer.toLowerCase());
}

export function paymentIntentCreate(intent: {
  ref: string; buyer: string; chainId: number; usdc: string; medium: string;
  totalUnits: number; creatorPayout: string; feeDestination: string; feeBps: number;
  creatorAmountUnits: number; feeAmountUnits: number; collectionId?: string | null;
  bundlePct?: number | null; expiresAt: number; lineItems: { titleId: string; creatorUnits: number }[];
}): void {
  // schema columns (verified): ref, buyer, chain_id, usdc, medium, status, txid,
  // paid_units, collection_id, bundle_pct, creator_payout, fee_destination,
  // fee_bps, creator_amount_units, fee_amount_units, total_units,
  // price_usd_listed, eu_consent_version, eu_consent_at, created_at, expires_at, paid_at
  run(
    `INSERT INTO intents (ref, buyer, chain_id, usdc, medium, status,
       collection_id, bundle_pct, creator_payout, fee_destination, fee_bps,
       creator_amount_units, fee_amount_units, total_units, created_at, expires_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    intent.ref, intent.buyer.toLowerCase(), intent.chainId, intent.usdc,
    intent.medium, "pending", intent.collectionId ?? null, intent.bundlePct ?? null,
    intent.creatorPayout.toLowerCase(), intent.feeDestination.toLowerCase(), intent.feeBps,
    intent.creatorAmountUnits, intent.feeAmountUnits, intent.totalUnits,
    NOW(), intent.expiresAt,
  );
  for (const li of intent.lineItems) {
    run(`INSERT INTO intent_titles (ref, title_id, creator_units) VALUES (?,?,?)`,
      intent.ref, li.titleId, li.creatorUnits);
  }
}

export function paymentIntentMarkPaid(ref: string, txHash: string, paidUnits: number): void {
  run(`UPDATE intents SET status='paid', txid=?, paid_units=?, paid_at=? WHERE ref=?`,
    txHash.toLowerCase(), paidUnits, NOW(), ref);
}

export function paymentIntentExpireStale(): number {
  const res = db.prepare(`UPDATE intents SET status='expired'
    WHERE status='pending' AND expires_at < ?`).run(NOW()) as any;
  return Number(res.changes ?? 0);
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

export function feedbackSetStatus(id: string, status: "resolved" | "dismissed"): void {
  run(`UPDATE feedback SET status=? WHERE id=?`, status, id);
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
  run(`INSERT INTO editions (title_id, n, txid, sha256, bytes, note, published_at,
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
  const pending = all(`SELECT email, code_ts, tries FROM beta_emails WHERE verified_at IS NULL`);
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
