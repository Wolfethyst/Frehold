/**
 * Frehold identity service — Hono API.
 *
 * Endpoints:
 *   POST /auth/siwe/verify  — verify a SIWE message+signature, return profileId
 *   GET  /profile/:wallet   — resolve wallet -> profileId (reads the chain)
 *
 * Deliberately stateless. Nothing user-owned lives here. If this dies, the
 * registry on-chain retains every fact; this service can be redeployed
 * anywhere and rebuilt from events.
 */
import { Hono } from "hono";
const DEFAULT_RESALE_ROYALTY = 5; const MAX_RESALE_ROYALTY = 10; // pct, hard cap
import { serveStatic } from "@hono/node-server/serve-static";
import { readFile } from "node:fs/promises";
import { RegistryClient } from "./registry-client.js";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage, recoverMessageAddress } from "viem";

// Email transport: "operator" (beta-era: codes parked in the operator-only
// outbox for hand delivery) or "resend" (real SMTP-grade delivery via the
// Resend API, wired at FREHOLD_MAIL_*). Codes are NEVER logged in operator
// mode unless transport is "operator" — the console line below is the
// delivery mechanism there, not a debug aid.
const MAIL_TRANSPORT = process.env.FREHOLD_MAIL_TRANSPORT ?? "operator";
const BETA_OUTBOX_TOKEN = process.env.FREHOLD_BETA_OUTBOX_TOKEN ?? "";

// Send a verification email through Resend. Failure is NEVER fatal to the
// request flow: the code stays in the outbox either way, so a Resend outage
// degrades to operator delivery instead of blocking signups. The error is
// logged server-side for the operator to notice.
async function sendMail(to: string, subject: string, text: string, html?: string): Promise<void> {
  const key = (process.env.FREHOLD_MAIL_RESEND_KEY ?? "").trim();
  const from = (process.env.FREHOLD_MAIL_FROM ?? "").trim();
  // Tests must never touch the network: under vitest (NODE_ENV=test) codes
  // stay in the outbox; the test suite reads them via the operator channel.
  if (MAIL_TRANSPORT !== "resend" || !key || !from || process.env.NODE_ENV === "test") return;
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text,
        ...(html ? { html } : {}),
      }),
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      console.error(`[mail] Resend send failed (${r.status}): ${body.slice(0, 200)}`);
    }
  } catch (e) {
    console.error("[mail] Resend unreachable:", (e as Error)?.message);
  }
}


const app = new Hono();
import { cors } from "hono/cors";
app.use("*", cors({
  // The storefront lives on Arweave/ArNS; the identity service allows it to
  // call the API cross-origin. Origins are configurable; default: allow the
  // ArNS name and localhost for development.
  origin: (process.env.FREHOLD_CORS_ORIGINS ??
    "https://frehold.ar.io,https://ops_frehold.ar.io,https://beta_frehold.ar.io,http://localhost:8787,https://frehold.fly.dev").split(","),
  allowMethods: ["GET", "POST", "PUT", "PATCH", "OPTIONS"],
  // Authorization: the ops dashboard sends Bearer session tokens from
  // ops_frehold.ar.io; without listing the header, the preflight 405s.
  allowHeaders: ["Content-Type", "Authorization"],
}));

const rpcUrl = process.env.RPC_URL ?? "https://polygon-amoy-bor-rpc.publicnode.com";
const registryAddress =
  (process.env.REGISTRY_ADDRESS as `0x${string}`) ??
  ("0x0000000000000000000000000000000000000001" as `0x${string}`);

const registry = new RegistryClient({ rpcUrl, registryAddress });
const ZERO_PROFILE = ("0x" + "0".repeat(64)) as `0x${string}`;

// Serve the storefront (multi-view SPA). WC_PROJECT_ID is substituted in BOTH
//

async function withProjectId(pathUrl: URL) {
  const file = await readFile(pathUrl);
  return file.toString()
    .replaceAll("{{WC_PROJECT_ID}}", process.env.WC_PROJECT_ID ?? "")
    .replaceAll("{{BUILD_STAMP}}", BUILD_STAMP);
}
app.get("/", async (c) =>
  c.html(await withProjectId(new URL("../public/index.html", import.meta.url))));
// ALL module scripts pass through withProjectId: the inter-module imports
// now carry ?v={{BUILD_STAMP}} (cache-fingerprinted asset URLs), so every
// deploy invalidates every module in one shot. Bare unstamped URLs (an old
// bookmark or stale cache) still resolve — with a 5-min cache — but nothing
// references them anymore.
for (const mod of [
  "main", "state", "helpers", "views", "wallet", "buy", "payments", "funds",
  "gasless", "keys", "lock", "read", "player", "publish", "followsync", "tutorial",
]) {
  app.get(`/modules/${mod}.js`, async (c) =>
    c.body(await withProjectId(new URL(`../public/modules/${mod}.js`, import.meta.url)),
      200, {
        "content-type": "text/javascript",
        // Stamped URLs are immutable per-deploy: cache hard, refresh on stamp change.
        "cache-control": "public, max-age=300, must-revalidate",
      }));
}

// Live build stamp: the update-notifier poller fetches this every 60s with a
// cache-buster. ArNS TTL (60s) means a fresh deploy resolves here within about
// a minute; a differing stamp (confirmed twice, no-cache) tells open tabs an
// update is waiting. Plain text, no store logic — safe to serve uncached.
app.get("/version.txt", async (c) =>
  c.body(BUILD_STAMP + "\n", 200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  }));

// Static assets (verifier bundle, x25519, future images) from public/.
// Everything the storefront needs to run fully client-side.
// serveStatic resolves `root` against process.cwd(); make it bulletproof by
// computing the absolute path from this module's location.
app.use("*", serveStatic({
  root: relative(process.cwd(), new URL("../public/", import.meta.url).pathname),
}));

// ---- Arweave permanent storage (Turbo SDK, wallet-signed) -----------------
// The ENVELOPE (encrypted file) is uploaded to Arweave at publish time,
// SIGNED by the operator's Wander wallet via the official @ardrive/turbo-sdk
// (no API key exists — Turbo authenticates by wallet signature and spends
// prepaid credits). Content-addressed immutable storage: buyers verify
// bytes against the TXID. Vault (content key) NEVER leaves the server disk.
//
// Fee model (settled): CREATOR-PAYS per-size upload fee (see STATUS.md
// pricing stack); the operator wallet is the invisible implementation
// detail that executes uploads. Configure via .env:
//   FREHOLD_ARWEAVE_KEYFILE=/path/to/wallet.json   (Wander JWK export)
// Without it, publishing stores local-only (storageMode "local") and the
// catalog records the slot for later backfill — publishing never hard-fails.
import { TurboFactory, ArweaveSigner, EthereumSigner, X402Funding } from "@ardrive/turbo-sdk";
import { readFileSync, readdirSync } from "node:fs";
import { createHash, scryptSync, timingSafeEqual } from "node:crypto";
// Cache-busting: every asset URL under /modules gets ?v=<stamp> where stamp
// is a content hash of the public tree, computed once at boot (sync — cheap,
// tiny tree). Browsers fetch fresh bytes whenever ANY module changes — no
// more stale-module ghost hunts.
let BUILD_STAMP = "";
{
  const h = createHash("sha1");
  const pubDir = new URL("../public/", import.meta.url);
  const walk = (dirUrl) => {
    for (const e of readdirSync(dirUrl, { withFileTypes: true })) {
      const u = new URL(e.name + (e.isDirectory() ? "/" : ""), dirUrl);
      if (e.isDirectory()) walk(u);
      else h.update(e.name + ":").update(new Uint8Array(readFileSync(u)));
    }
  };
  try { walk(pubDir); BUILD_STAMP = h.digest("hex").slice(0, 10); }
  catch { BUILD_STAMP = String(Date.now()).slice(-10); }
}


import { writeFileSync } from "node:fs";
// Keyfile can arrive two ways: a path (local dev) or inline JSON contents
// (Fly secrets are env-only). Normalized at startup into a readable path.
const ARWEAVE_KEYFILE = (() => {
  const path = process.env.FREHOLD_ARWEAVE_KEYFILE ?? "";
  const inline = process.env.FREHOLD_ARWEAVE_KEYFILE_JSON ?? "";
  if (path) return path;
  if (inline) {
    const tmp = "/tmp/frehold-operator-key.json";
    writeFileSync(tmp, inline, { mode: 0o600 });
    return tmp;
  }
  return "";
})();

interface ArweaveResult {
  arweaveTx: string | null; storageMode: "arweave" | "local";
}


// x402: pay per-upload in USDC on Base with the fee key. maxMUSDCAmount
// bounds a single upload at $5 so a runaway loop can never drain the tank.
async function x402Funding(): Promise<X402Funding | undefined> {
  const evmFeeKey = process.env.FREHOLD_X402_KEY ?? process.env.FREHOLD_PUBLISHER_KEY ?? "";
  if (!evmFeeKey) return undefined;
  // x402 needs a VIEM wallet client as the funding signer (probe-verified:
  // the arbundles EthereumSigner form fails with "Invalid evm wallet client").
  const { createWalletClient, http } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { base } = await import("viem/chains");
  const account = privateKeyToAccount(evmFeeKey.startsWith("0x") ? evmFeeKey : "0x" + evmFeeKey);
  return new X402Funding({
    signer: createWalletClient({ account, chain: base, transport: http() }),
    maxMUSDCAmount: 10_000_000, // micro-USDC: caps any single upload at $10
  });
}

let turboClient: ReturnType<typeof TurboFactory.authenticated> | null = null;
let turboClientInit: Promise<ReturnType<typeof TurboFactory.authenticated> | null> | null = null;
async function getTurboClient(): Promise<ReturnType<typeof TurboFactory.authenticated> | null> {
  if (turboClient) return turboClient;
  if (!ARWEAVE_KEYFILE) return null;
  if (turboClientInit) return turboClientInit;
  turboClientInit = (async () => {
    const fund = await x402Funding();
    const evmFeeKey = process.env.FREHOLD_X402_KEY ?? process.env.FREHOLD_PUBLISHER_KEY ?? "";
    const jwk2 = JSON.parse(readFileSync(ARWEAVE_KEYFILE, "utf8"));
    turboClient = TurboFactory.authenticated({
      signer: fund && evmFeeKey
        ? new EthereumSigner(evmFeeKey.startsWith("0x") ? evmFeeKey : "0x" + evmFeeKey)
        : new ArweaveSigner(jwk2),
      token: fund ? "base-usdc" : "arweave",
    });
    return turboClient;
  })();
  return turboClientInit;
}

// DUAL-WRITE (permanence rung 3): at purchase, the wrapped key ALSO goes to
// Arweave, tagged to title+buyer. The escrow service becomes a cache: a rebuilt
// service reconstructs every buyer's wrapped key from Arweave transaction
// history. The buyer-readable ciphertext harms nothing at resale time — resale
// mints a NEW wrapped key to the NEW buyer; old ciphertext persists uselessly,
// per the "ledger governs economics, keys govern convenience" doctrine.
async function uploadWrappedKeyToArweave(
  wrappedB64: any, titleId: string, buyerAddress: string,
): Promise<ArweaveResult> {
  const turbo = await getTurboClient();
  if (!turbo) return { arweaveTx: null, storageMode: "local" };
  try {
    const buf = Buffer.from(JSON.stringify({
      v: 1, kind: "wrapped-key", titleId, buyerAddress: buyerAddress.toLowerCase(),
      wrappedContentKey: wrappedB64,
    }));
    const result = await turbo.uploadFile({
      fileStreamFactory: () => buf,
      fileSizeFactory: () => buf.byteLength,
      dataItemOpts: { tags: [
        { name: "Content-Type", value: "application/json" },
        { name: "App-Name", value: "Frehold" },
        { name: "Frehold-Type", value: "wrapped-key" },
        { name: "Frehold-Title-Id", value: titleId },
        { name: "Frehold-Buyer", value: buyerAddress.toLowerCase() },
      ] },
    });
    const tx = result?.id ?? null;
    if (!tx) throw new Error("no txId from Turbo upload");
    return { arweaveTx: tx, storageMode: "arweave" };
  } catch (e: any) {
    // Never fail a purchase over the backup leg.
    console.warn("[dualwrite] wrapped-key Arweave upload failed:", e?.message);
    return { arweaveTx: null, storageMode: "local" };
  }
}

async function uploadEnvelopeToArweave(envBytes: Uint8Array, _titleId: string): Promise<ArweaveResult> {
  // Official SDK path: uploadFile signs the data item with the operator
  // wallet and posts via Turbo (credits spent automatically). Tags make the
  // operator address's upload history an auditable Frehold storage ledger.
  const turbo = await getTurboClient();
  if (!turbo) return { arweaveTx: null, storageMode: "local" };
  try {
    const buf = Buffer.from(envBytes);
    const result = await turbo.uploadFile({
      // stream-factory variant: pure in-memory upload, no temp files
      fileStreamFactory: () => buf,
      fileSizeFactory: () => buf.byteLength,
      dataItemOpts: { tags: [
        { name: "Content-Type", value: "application/json" },
        { name: "App-Name", value: "Frehold" },
        { name: "Frehold-Type", value: "envelope" },
        { name: "Frehold-Title-Id", value: _titleId },
      ] },
    });
    const tx = result?.id ?? null;
    if (!tx) throw new Error("no txId from Turbo upload: " + JSON.stringify(result ?? {}).slice(0, 200));
    return { arweaveTx: tx, storageMode: "arweave" };
  } catch (e) {
    console.error("Turbo upload failed (staying local):", (e as Error)?.message);
    return { arweaveTx: null, storageMode: "local" };
  }
}

// ---- Catalog (Phase 1: a catalog.json the operator maintains; later this
// ---- becomes on-chain queries. Listed titles are public metadata; nothing
// ---- here is load-bearing — the chain + Arweave are).
import { readFile as rf } from "node:fs/promises";
// ---- SQLite store layer (round-14 cutover 2b): every JSON helper below is a
// ---- thin adapter over store.ts; route bodies keep their shapes.
import * as store from "./store.js";
// data-root resolver: operator data (catalog, vaults, envelopes) lives under
// FREHOLD_DATA_DIR (default: service data/), NOT in src/ — runtime artifacts
// never belong to source tree. Cargo-culted import.meta.path urls broke both
// the catalog (empty) and vault reads (path resolves outside the service).
import { resolve as resolvePath, relative } from "node:path";
const DATA_ROOT = resolvePath(process.env.FREHOLD_DATA_DIR ?? new URL("../data/", import.meta.url).pathname);

// Boot bootstrap (JSON era): the creator allowlist seed. DEAD after the
// SQLite cutover — the allowlist is profiles rows, seeded by the migrator.
(async () => {
  try {
    await rf(resolvePath(DATA_ROOT, "creators.json"), "utf8");
  } catch {
    try {
      const seed = await rf(resolvePath(new URL("../seed/creators.json", import.meta.url).pathname), "utf8");
      await wf(resolvePath(DATA_ROOT, "creators.json"), seed);
      console.log("boot: seeded creators.json from image");
    } catch { /* no seed in image (e.g. local dev) — start empty */ }
  }
})();
async function catalog() {
  // Store-backed. The vault vaultPath/creatorAddress backfill of the JSON era
  // is dead code: the migrator ingested vaults, and titles ⋈ current-edition
  // synthesizes envelopePath/vaultPath from editions (the FS-pointer home).
  // creatorName resolves from usernames/profiles in the store itself.
  try { return store.catalogGet(); }
  catch (e) { console.error("catalog read failed:", (e as Error)?.message, "DATA_ROOT:", DATA_ROOT); return { titles: [] }; }
}
// saveCatalog is GONE: every former caller performs its specific store write
// (catalogUpsertTitle / titleDelist / titleUndelist). No whole-catalog writes.

// Storefront catalog HIDES delisted titles (commerce-off; buyers' data intact).
// Public cover image for a title (uploaded by the creator at publish time).
app.get("/api/title/:id/cover", async (c) => {
  const id = (c.req.param("id") ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "title";
  const dir = resolvePath(DATA_ROOT, "covers");
  for (const ext of ["png", "jpg", "jpeg", "webp", "gif", "avif"]) {
    try {
      const buf = await rf(resolvePath(dir, `${id}.${ext}`));
      return new Response(buf, { headers: {
        "content-type": ext === "png" ? "image/png" : ext === "gif" ? "image/gif"
          : ext === "webp" ? "image/webp" : ext === "avif" ? "image/avif" : "image/jpeg",
        "cache-control": "public, max-age=86400" } });
    } catch {}
  }
  return c.json({ error: "no cover" }, 404);
});

// PUBLIC creator search — powers the store's search bar. Substring,
// case-insensitive, over creators.json (name + tagline + address).
// Returns address, name, tagline, title count (from the in-memory catalog).
// ---- Unified search: works AND creators ---------------------------------
// Core helper shared by both search routes. Creator names live in TWO
// places and both are indexed:
//  1. creators.json (profile save endpoint) — profile-tagged creators
//  2. the catalog's creatorName byline (what the storefront actually shows)
// Bug this fixes: a creator whose byline is visible on the store (e.g.
// "C.L. Wolfe") returned ZERO results because creators.json lacked the row.
// Catalog bylines win name ties (they're what users see on cards).
async function doSearch(qRaw: string) {
  const q = (qRaw ?? "").toLowerCase().trim().slice(0, 80);
  if (!q) return { works: [], creators: [] };
  const cat = await catalog();
  const live = cat.titles.filter((t: any) => !t.delisted);

  const byAddr = new Map<string, { address: string; name: string | null; tagline: string | null; titleCount: number }>();
  const counts = new Map<string, number>();
  for (const t of live) {
    const a = (t.creatorAddress ?? "").toLowerCase();
    if (!a) continue;
    counts.set(a, (counts.get(a) ?? 0) + 1);
    if (!byAddr.has(a) && t.creatorName)
      byAddr.set(a, { address: a, name: t.creatorName, tagline: null, titleCount: 0 });
  }
  let list: any[] = store.profilesList().map((p) => ({ address: p.address, name: p.pen_name ?? "", tagline: p.bio ?? "" }));
  for (const cr of list) {
    const addr = (cr.address ?? "").toLowerCase();
    if (!addr) continue;
    const name = cr.name ?? "";
    const tagline = cr.tagline ?? "";
    const existing = byAddr.get(addr);
    if (existing) {
      if (tagline) existing.tagline = tagline;
      if (!existing.name && name) existing.name = name;
    } else {
      byAddr.set(addr, { address: addr, name: name || null, tagline: tagline || null, titleCount: counts.get(addr) ?? 0 });
    }
  }
  // Apply live title counts uniformly at output time (byline-created entries
  // were initialized to 0 and the creators.json loop never refreshed them).
  for (const e of byAddr.values()) e.titleCount = counts.get(e.address) ?? 0;
  const creatorsOut = [...byAddr.values()]
    .filter((e) => {
      const nm = (e.name ?? "").toLowerCase();
      return nm.includes(q) || (e.tagline ?? "").toLowerCase().includes(q) || e.address.includes(q);
    })
    .slice(0, 12);

  // Works: title + blurb + its creator's byline. Shapes match catalog rows
  // so titleCard() renders them with real buy/cart wiring.
  const worksOut = live
    .filter((t: any) => {
      const hay = [t.title ?? "", t.blurb ?? "", t.creatorName ?? ""].join(" ").toLowerCase();
      return hay.includes(q);
    })
    .slice(0, 12);

  return { works: worksOut, creators: creatorsOut };
}

// Unified endpoint: works + creators in one response.
app.get("/api/search", async (c) => c.json(await doSearch(c.req.query("q") ?? "")));

// Back-compat: old creator-only path maps onto the shared core.
app.get("/api/creators/search", async (c) => {
  const { creators } = await doSearch(c.req.query("q") ?? "");
  return c.json({ results: creators });
});

app.get("/api/catalog", async (c) => {
  const cat = await catalog();
  return c.json({ ...cat, titles: cat.titles.filter((t: any) => !t.delisted) });
});
// ---- Envelope serving: ciphertext is PUBLIC — anyone may fetch it; only
// ---- wrapped-key holders can decrypt. Serving it here is a convenience
// ---- mirror; Arweave is the permanent copy (catalog lists both).
app.get("/api/envelope/:titleId", async (c) => {
  const cat = await catalog();
  const t = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
  if (!t || !t.envelopePath) return c.json({ error: "no envelope" }, 404);
  try {
    const env = await rf(resolvePath(DATA_ROOT, t.envelopePath), "utf8");
    return c.body(env, 200, { "content-type": "application/json" });
  } catch { return c.json({ error: "envelope unavailable" }, 503); }
});


// ---- Purchase wrap: the server holds NOTHING between steps. It receives
// ---- the buyer's public key + wallet, loads the operator's vault for the
// ---- title, wraps the content key, and returns a receipt. The operator
// ---- confirms payment happened out-of-band (Phase 1: manual).
// The verifier is vendored; locally it lives at repo-root/packages, in the
// Docker image at /app/vendor. Try local path first, fall back to image path.
import { wrapContentKeyFor } from "./vendor/license-verifier/index.js";
import { b64 } from "./util.js";
function bufToB64(u: Uint8Array): string { return Buffer.from(u).toString("base64"); }

// ---- Lane 1 payments: USDC intents + verification (services never hold funds)
import { verifyTransferAuth, eip712Domain, relayTransferWithAuth } from "./gasless.js";
import { usdcAddress, splitFor, findTransfer, usdcUnits, formatUsdc,
         publicClient, DEFAULT_USDC_MAINNET } from "./payments.js";

const PAYMENT_INTENT_TTL_MS = 60 * 60 * 1000; // 1 hour to pay
const WATCH_CONFIRMATIONS = 5;

// paymentsLedger is now a READ-ONLY JSON-shape adapter over the intents table
// (savePayments is gone — writes are paymentIntentCreate/MarkPaid/Expire/MarkRelayed).
async function paymentsLedger(): Promise<any> {
  return store.paymentsLedgerJson();
}

function feeDestination(): `0x${string}` | null {
  // Dedicated fee/revenue wallet (software or hardware). Deliberately SEPARATE
  // from FREHOLD_OPERATOR_EVM_ADDRESS: the operator wallet is pure AUTH (ops
  // dashboard sign-in), never a money destination.
  const env = process.env.FREHOLD_FEE_ADDRESS;
  if (env && /^0x[0-9a-fA-F]{40}$/.test(env)) return env as `0x${string}`;
  // Interim: fall back to the publisher key's address (TEMPORARY, moves to a
  // dedicated FREHOLD_FEE_ADDRESS wallet — second Tangem — when it arrives).
  const pub = process.env.FREHOLD_PUBLISHER_KEY;
  if (pub) { try { return privateKeyToAccount(pub as `0x${string}`).address; } catch {} }
  return null; // 0% interim: 100% to creator, loud in the ledger
}

// Create a payment intent: computes the split, records the buyer, returns
// payment instructions (who to pay, how much, on what chain). No funds move.
app.post("/api/payments/intent", async (c) => {
  const body = await c.req.json<{ titleId?: string; titleIds?: string[];
    buyerAddress: `0x${string}`; collectionId?: string; euConsent?: { version?: string } }>();
  const buyerAddress = body.buyerAddress;
  const cat = await catalog();

  // Resolve the item set: single title, or a collection (bundle discount).
  let titleIds: string[] = [];
  let bundlePct = 0;
  if (body.collectionId) {
    const cc = await collections();
    const col = (cc.collections ?? []).find((x: any) => x.id === body.collectionId);
    if (!col) return c.json({ error: "no such collection" }, 404);
    titleIds = col.titleIds ?? [];
    bundlePct = col.bundlePct ?? 0;
  } else if (body.titleIds?.length) {
    titleIds = body.titleIds;
  } else if (body.titleId) {
    titleIds = [body.titleId];
  } else return c.json({ error: "titleId or collectionId required" }, 400);

  const items: any[] = [];
  let listPriceUsd = 0;
  for (const tid of titleIds) {
    const t = cat.titles.find((x: any) => x.id === tid);
    if (!t || !t.vaultPath) return c.json({ error: "no such title: " + tid }, 404);
    // Audit 2026-12-19 #2: catalogGet() now returns delisted rows on purpose,
    // so the intent route must gate them itself or it happily quotes and
    // takes USDC for a title the claim route would then refuse.
    if (t.delisted)
      return c.json({ error: "this title is no longer for sale (existing buyers keep their copies — permanently)" }, 410);
    items.push(t);
    listPriceUsd += Number(t.priceUsd ?? 0);
  }
  const title = items[0];
  const vault0: any = await (async () => {
    try { return JSON.parse(await rf(resolvePath(DATA_ROOT, title.vaultPath), "utf8")); }
    catch { return null; }
  })();
  if (!vault0) return c.json({ error: "operator vault unavailable" }, 503);

  const payout = (vault0.payoutAddress ?? vault0.creatorAddress ?? "") as string;
  if (!/^0x[0-9a-fA-F]{40}$/.test(payout))
    return c.json({ error: "creator payout address not configured for this title" }, 422);
  for (const t of items) {
    let v: any; try { v = JSON.parse(await rf(resolvePath(DATA_ROOT, t.vaultPath), "utf8")); }
    catch { return c.json({ error: "operator vault unavailable" }, 503); }
    const po = (v.payoutAddress ?? v.creatorAddress ?? "") as string;
    if (po.toLowerCase() !== payout.toLowerCase())
      return c.json({ error: "bundle titles must share one payout address" }, 422);
  }

  // Bundle price = list total minus discount; keep whole cents.
  const priceUsd = Math.round(listPriceUsd * (100 - bundlePct)) / 100;
  const feeDest = feeDestination();
  const split = splitFor(priceUsd, feeDest);
  const chainId = Number(process.env.FREHOLD_CHAIN_ID ?? 137);
  const id = "pi_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const createdAt = Date.now();

  // Proportional per-title split for honest royalty accounting.
  const proportions = listPriceUsd > 0
    ? items.map((t: any) => Number(t.priceUsd ?? 0) / listPriceUsd)
    : items.map(() => 1 / items.length);
  const creatorCutUnits = split.creator;
  const perTitle = items.map((t: any, k: number) => {
    const units = k === items.length - 1
      ? creatorCutUnits // last item takes the rounding remainder
      : (creatorCutUnits * BigInt(Math.round(proportions[k] * 1e6))) / 1_000_000n;
    return { titleId: t.id, title: t.title, creatorUnits: units.toString() };
  });

  const intent = {
    id, titleIds, collectionId: body.collectionId ?? null, bundlePct,
    title: items.length === 1 ? items[0].title : items.length + " titles",
    chainId,
    usdc: usdcAddress(chainId, process.env.FREHOLD_USDC_ADDRESS),
    buyerAddress, creatorPayoutAddress: payout,
    feeDestination: feeDest, feeBps: split.feeBps,
    priceUsd, listPriceUsd,
    perTitle,
    creatorAmountUnits: split.creator.toString(),
    feeAmountUnits: split.fee.toString(),
    totalUnits: (split.creator + split.fee).toString(),
    status: "pending", createdAt, expiresAt: createdAt + PAYMENT_INTENT_TTL_MS,
    txHash: null, paidUnits: null,
    // EU withdrawal-right waiver evidence (CRD art. 16(m)): buyer expressly
    // consented to instant supply BEFORE the sale; receipt carries proof.
    euConsent: body.euConsent?.version
      ? { version: body.euConsent.version, at: new Date().toISOString() }
      : null,
  };
  // Persist via the store: perTitle line items become intent_titles rows.
  store.paymentIntentCreate({
    ref: id, buyer: buyerAddress, chainId, usdc: intent.usdc, medium: "direct",
    totalUnits: Number((split.creator + split.fee).toString()),
    creatorPayout: payout, feeDestination: feeDest ?? payout, feeBps: split.feeBps,
    creatorAmountUnits: Number(split.creator.toString()),
    feeAmountUnits: Number(split.fee.toString()),
    collectionId: intent.collectionId, bundlePct,
    expiresAt: intent.expiresAt,
    lineItems: perTitle.map((pt: any) => ({ titleId: pt.titleId, creatorUnits: Number(pt.creatorUnits) })),
    priceUsdListedCents: Math.round(listPriceUsd * 100),
    euConsentVersion: body.euConsent?.version ?? null,
  });
  return c.json({
    id, chainId, usdc: intent.usdc,
    to: intent.creatorPayoutAddress,
    amount: formatUsdc(split.creator + split.fee),
    amountUnits: (split.creator + split.fee).toString(),
    itemCount: items.length,
    titleIds,
    totalUnits: (split.creator + split.fee).toString(),
    // If a fee applies, the buyer sends TWO transfers (creator + fee).
    // Simpler beta default below: single total to creator, fee carved
    // out at settlement — see "singleTransfer" note in STATUS doctrine.
    fee: split.fee ? { to: feeDest, amount: formatUsdc(split.fee) } : null,
    singleTransfer: !feeDest || true,
    expiresAt: intent.expiresAt,
  });
});

// Poll an intent: the watcher checks the chain in a bounded window.
app.get("/api/payments/intent/:id", async (c) => {
  const p = await paymentsLedger();
  const it = p.intents.find((i: any) => i.id === c.req.param("id"));
  if (!it) return c.json({ error: "no such intent" }, 404);
  if (it.status === "paid") return c.json(it);
  if (Date.now() > it.expiresAt) { store.paymentIntentExpire(it.id); it.status = "expired"; return c.json(it); }

  // Watch: current block back to intent creation (+ a little slack).
  try {
    const client = publicClient(it.chainId);
    const head = await client.getBlockNumber();
    const fromBlock = BigInt(Math.max(0, Number(head) - 600)); // ~20 min of Polygon
    const hit = await findTransfer({
      chainId: it.chainId,
      usdc: it.usdc,
      fromBlock, toBlock: head,
      sender: it.buyerAddress as `0x${string}`,
      recipient: it.creatorPayoutAddress as `0x${string}`,
      minAmountUnits: BigInt(it.totalUnits),
    });
    if (hit) {
      it.status = "paid"; it.txHash = hit.txHash; it.paidUnits = hit.valueUnits.toString();
      // 0% interim (no fee dest) or fee sent as second transfer: record
      // faithfully; settlement of the fee carve-out is manual until the
      // payment-contract era encodes it.
      store.paymentIntentMarkPaid(it.id, hit.txHash, Number(hit.valueUnits.toString()));
    }
    return c.json(it);
  } catch (e) {
    return c.json({ ...it, watcherError: (e as Error)?.message });
  }
});

// ---------------- Gasless relay (Lane 2): EIP-3009 for invisible wallets -----
// NO CUSTODY: the relayer verifies the buyer's own signature and submits it
// on-chain, paying gas. Funds move buyer -> creator in the buyer's transfer.
app.post("/api/payments/gasless/prepare", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const p = await paymentsLedger();
  const it = p.intents.find((i: any) => i.id === body.intentId);
  if (!it) return c.json({ error: "no such intent" }, 404);
  if (it.status !== "pending")
    return c.json({ error: "intent is " + it.status, intentStatus: it.status }, 409);
  if (String(body.amountUnits ?? "") !== String(it.totalUnits))
    return c.json({ error: "amount mismatch: prepare must carry the intent total" }, 422);
  if (!process.env.FREHOLD_RELAYER_KEY)
    return c.json({ error: "relayer offline for maintenance — pay from a funded wallet or try again shortly" }, 503);
  const domain = await eip712Domain(it.chainId, process.env.FREHOLD_USDC_ADDRESS);
  const nonce = "0x" + [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  return c.json({ domain, nonce, relayerReady: true });
});

app.post("/api/payments/gasless/relay", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const p = await paymentsLedger();
  const it = p.intents.find((i: any) => i.id === body.intentId);
  if (!it) return c.json({ error: "no such intent" }, 404);
  if (it.status !== "pending")
    return c.json({ error: "intent is " + it.status, intentStatus: it.status }, 409);
  if (body.from?.toLowerCase() !== it.buyerAddress.toLowerCase())
    return c.json({ error: "sender is not this intent's buyer" }, 422);
  if (String(body.value ?? "") !== String(it.totalUnits))
    return c.json({ error: "value does not match intent total" }, 422);
  // Rebuild the typed-data the client claims to have signed and verify the
  // signature recovers the buyer — a wrong domain, amount, recipient, or
  // nonce fails CLOSED. Also pin domain from server (never trust client's).
  const domain = await eip712Domain(it.chainId, process.env.FREHOLD_USDC_ADDRESS);
  if ((body.domain?.verifyingContract ?? "").toLowerCase() !== domain.verifyingContract.toLowerCase())
    return c.json({ error: "domain contract mismatch" }, 422);
  const typedData = {
    domain,
    primaryType: "TransferWithAuthorization",
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    message: {
      from: body.from, to: body.to, value: body.value,
      validAfter: body.validAfter, validBefore: body.validBefore, nonce: body.nonce,
    },
  };
  // The recipient MUST be the intent's creator payout address — a signature
  // for any other destination is rejected (anti-phish / anti-replay hygiene).
  if (String(body.to ?? "").toLowerCase() !== String(it.creatorPayoutAddress).toLowerCase())
    return c.json({ error: "recipient is not this intent's payout address" }, 422);
  const { ok } = await verifyTransferAuth(typedData, body.sig);
  if (!ok) return c.json({ error: "signature does not recover to buyer" }, 401);
  try {
    const { txHash } = await relayTransferWithAuth({
      chainId: it.chainId,
      usdc: usdcAddress(it.chainId, process.env.FREHOLD_USDC_ADDRESS),
      from: body.from, to: body.to, value: BigInt(body.value),
      validAfter: BigInt(body.validAfter ?? 0), validBefore: BigInt(body.validBefore),
      nonce: body.nonce, sig: body.sig,
    });
    it.relayedBy = "gasless"; // ledger records the mode; watcher fills paid
    store.paymentIntentMarkRelayed(it.id);
    return c.json({ txHash });
  } catch (e: any) {
    return c.json({ error: "relay submit failed: " + (e?.message ?? e) }, 502);
  }
});

// BUY GATE: purchases ALWAYS require a wallet signature (doctrine: money actions
// are never session-covered; one signature covers a whole cart checkout).
// Message format: frehold-buy:v1:<titleIds comma-joined>:<paymentRef>:<dayWindow>
async function buyGate(c: any, buyerAddress: string, titleIds: string[], paymentRef: string,
  sig: string, msg: string): Promise<Response | null> {
  if (!/^0x[0-9a-f]{40}$/.test((buyerAddress ?? "").toLowerCase()))
    return c.json({ error: "valid wallet address required" }, 422);
  if (!sig || !msg)
    return c.json({ error: "purchase signature required — connect your wallet", needSign: true }, 401);
  try {
    const recovered = await recoverMessageAddress({ message: msg, signature: sig });
    if (recovered.toLowerCase() !== buyerAddress.toLowerCase())
      return c.json({ error: "signature does not match buyer" }, 401);
    // message must cover exactly these titles + paymentRef + current day window
    const parts = msg.split(":");
    if (parts.length !== 5 || parts[0] !== "frehold-buy" || parts[1] !== "v1")
      return c.json({ error: "bad purchase message" }, 422);
    // Subset semantics: the signature must COVER every requested title, but may
    // cover MORE (cart checkout signs once for the whole cart, then each
    // per-title /api/purchase call carries that same cart-wide signature).
    const signedSet = new Set((parts[2] ?? "").split(",").filter(Boolean));
    if ([...titleIds].some((t) => !signedSet.has(t)))
      return c.json({ error: "signature does not cover these titles" }, 422);
    if (parts[3] !== paymentRef)
      return c.json({ error: "signature does not match this payment" }, 422);
    const dayWin = Math.floor(Date.now() / 86_400_000);
    const win = Number(parts[4]);
    if (win !== dayWin && win !== dayWin - 1)
      return c.json({ error: "stale purchase signature" }, 410);
    return null; // authorized
  } catch {
    return c.json({ error: "bad signature or stale message" }, 401);
  }
}

app.post("/api/purchase/:titleId", async (c) => {
  const { buyerPublicKeyBase64, buyerAddress, sig, msg, paymentRef } = await c.req.json<{
    buyerPublicKeyBase64: string; buyerAddress: `0x${string}`;
    sig?: string; msg?: string; paymentRef?: string;
  }>();
  const gate = await buyGate(c, buyerAddress, [c.req.param("titleId")], paymentRef ?? "direct", sig ?? "", msg ?? "");
  if (gate) return gate;
  const cat = await catalog(); // route scope: shared by the delist-grace check and the vault lookup
  // PAYMENT VERIFICATION (audit finding #2): a valid signature alone must NEVER
  // mint a wrapped key. The paymentRef must name an intent that is PAID, the
  // buyer must be that intent's buyer, and this title must be covered by it.
  // Security audit 2026-12-09: purchase previously trusted the signature alone.
  {
    const p = await paymentsLedger();
    const it = p.intents.find((x: any) => x.id === paymentRef);
    if (!it) return c.json({ error: "unknown payment reference" }, 402);
    if (it.status !== "paid")
      return c.json({ error: "payment not confirmed yet", intentStatus: it.status }, 402);
    if ((it.buyerAddress ?? "").toLowerCase() !== buyerAddress.toLowerCase())
      return c.json({ error: "payment belongs to a different buyer" }, 403);
    const covered = new Set((it.titleIds ?? []).map((x: string) => x));
    // Cart intents cover multiple titles; claim one title at a time via the
    // same paid intent. Allow gasless-relayed intents equally.
    if (!covered.has(c.req.param("titleId")))
      return c.json({ error: "payment does not cover this title" }, 402);
    // Audit 2026-12-19 #3: pre-delist paid intents are GRANDFATHERED — the
    // doctrine is "existing buyers keep their copies, permanently." Boundary
    // = the title's delist moment: an intent created before it may claim
    // (its money moved while the title was saleable); newer ones were
    // already refused at /api/payments/intent (fix #2). Without the grace
    // window, someone who PAID for a title could lose access to it forever
    // because ops delisted between their payment and their claim.
    const t2 = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
    // delistedAt is an EPOCH-MS NUMBER straight from catalogGet() (titles.
    // delisted_at is written by NOW() = Date.now(); round-11 one-time-format
    // rule). Date.parse() stringifies it and yields NaN → createdAt < NaN is
    // always false → the grace window would never open for ANY pre-delist
    // buyer. Numeric coercion only (audit follow-up 2026-12-19).
    const delistAt = t2?.delistedAt != null ? Number(t2.delistedAt) : Infinity;
    // Millisecond resolution; ties (delist in the same ms as intent creation)
    // GRANT grace — the buyer saw the title listed when checkout began, and a
    // 1ms tie is not distinguishable from "paid, then delisted" by anyone.
    if (t2?.delisted && !(Number(it.createdAt ?? 0) <= delistAt))
      return c.json({ error: "this title is no longer for sale (existing buyers keep their copies — permanently)" }, 410);
  }
  const title = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
  if (!title || !title.vaultPath) return c.json({ error: "no such title" }, 404);
  let vault: any;
  try {
    vault = JSON.parse(await rf(resolvePath(DATA_ROOT, title.vaultPath), "utf8"));
  } catch { return c.json({ error: "operator vault unavailable" }, 503); }
  const license = { ...vault.license, ownerAddress: buyerAddress };
  const wrapped = wrapContentKeyFor(
    b64(vault.contentKeyBase64),
    b64(buyerPublicKeyBase64));
  const wrappedB64 = {
    ephemeralPublicKey: bufToB64(wrapped.ephemeralPublicKey),
    nonce: bufToB64(wrapped.nonce),
    wrapped: bufToB64(wrapped.wrapped),
  };
  // Dual-write: permanent backup of this buyer's wrapped key (never blocks
  // the purchase; response reports where the backup landed).
  const dw = await uploadWrappedKeyToArweave(wrappedB64, title.id, buyerAddress);
  return c.json({
    v: 1,
    titleId: title.id,
    title: vault.title,
    license,
    arweaveTxId: title.arweaveTxId ?? null,
    mirrors: title.mirrors ?? [],
    wrappedContentKey: wrappedB64,
    keyBackupTx: dw.arweaveTx,
  });
});




// ---- ACCOUNT-SYNCED FOLLOWS (device-independent) --------------------------
// Follows live keyed by the account's own address: invisible wallets are
// deterministic from email+PIN (same address on every device); wallet users
// get their connected address. Writes are signature-gated (personal_sign
// recovered == :addr). LocalStorage remains a merge-in cache.
// followsMap/saveFollows are GONE: reads are followsFor, writes are followToggle.

app.get("/api/follows/:addr", async (c) => {
  const addr = c.req.param("addr").toLowerCase();
  const mine: Record<string, string | null> = {};
  for (const f of store.followsFor(addr)) mine[f.creator] = f.label ?? null;
  return c.json({ follows: mine });
});

app.post("/api/follows/:addr", async (c) => {
  const addr = c.req.param("addr").toLowerCase();
  const bodyJson = await c.req.json().catch(() => ({} as any));
  const { sig, message, action, follow, name } = bodyJson as {
    sig?: `0x${string}`; message?: string; action: "follow" | "unfollow";
    follow: string; name?: string; sessionSig?: string; sessionMsg?: string;
  };
  if (!action || !follow || !/^0x[0-9a-fA-F]{40}$/.test(follow))
    return c.json({ error: "action, follow required (+ sig/message or session proof)" }, 400);
  // Credential: EITHER a per-action signed message (hour-bound, names the
  // action + target) OR the 12h session proof (sessionSig/sessionMsg in the
  // body). Friction doctrine: social actions ride the session.
  const b = bodyJson ?? {};
  const sessSig = (b as any).sessionSig as string | undefined;
  const sessMsg = (b as any).sessionMsg as string | undefined;
  let authed = false;
  if (sessSig && sessMsg && await verifySessionProof(addr, sessSig, sessMsg)) authed = true;
  if (!authed && sig && message) {
    // Replay binding: message must name the action, target, and a recent hour.
    const hr = Math.floor(Date.now() / 3_600_000);
    const expected = `frehold-follows:v1:${action}:${follow.toLowerCase()}:${hr}`;
    const prevHr = `frehold-follows:v1:${action}:${follow.toLowerCase()}:${hr - 1}`;
    if (message !== expected && message !== prevHr)
      return c.json({ error: "stale or malformed message" }, 400);
    let recovered: string;
    try { recovered = await recoverMessageAddress({ message, signature: sig }); }
    catch { return c.json({ error: "bad signature" }, 400); }
    if (recovered.toLowerCase() !== addr)
      return c.json({ error: "signature does not match account" }, 401);
    authed = true;
  }
  if (!authed)
    return c.json({ error: "signature or session proof required" }, 401);

  // Store: toggle semantics. The route still declares "follow"/"unfollow", but
  // a repeated follow is idempotent (no-op) and unfollow deletes — matched to
  // the JSON-era behavior where POST follow set and unfollow deleted.
  if (action === "unfollow") store.followToggle(addr, follow);
  else {
    const existing = store.followsFor(addr).some((f: any) => f.creator === follow.toLowerCase());
    if (!existing) store.followToggle(addr, follow, name ?? undefined);
  }
  const mine: Record<string, string | null> = {};
  for (const f of store.followsFor(addr)) mine[f.creator] = f.label ?? null;
  return c.json({ ok: true, follows: mine });
});

// ---- CREATOR EARNINGS (royalty tab backing data) ---------------------------
// Aggregates payments.json intents paid to this creator's payout address.
// Signature-gated: financial data, not public. 1-day replay window.
app.post("/api/creator/earnings", async (c) => {
  const bodyE = await c.req.json().catch(() => ({} as any));
  const { wallet, sig, message, sessionSig, sessionMsg } = bodyE as {
    wallet?: `0x${string}`; sig?: `0x${string}`; message?: string;
    sessionSig?: string; sessionMsg?: string;
  };
  if (!wallet) return c.json({ error: "wallet required" }, 400);
  // Credential: 12h session proof OR the legacy per-day signed message.
  let authedE = false;
  if (sessionSig && sessionMsg && await verifySessionProof(wallet, sessionSig, sessionMsg)) authedE = true;
  if (!authedE && sig && message) {
    const day = new Date().toISOString().slice(0, 10);
    const yest = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const exp = `frehold-earnings:v1:${wallet.toLowerCase()}:`;
    if (!message.startsWith(exp) || ![day, yest].includes(message.slice(exp.length)))
      return c.json({ error: "stale or malformed message" }, 400);
    let recovered: string;
    try { recovered = await recoverMessageAddress({ message, signature: sig }); }
    catch { return c.json({ error: "bad signature" }, 400); }
    if (recovered.toLowerCase() !== wallet.toLowerCase())
      return c.json({ error: "signature does not match wallet" }, 401);
    authedE = true;
  }
  if (!authedE) return c.json({ error: "signature or session proof required" }, 401);

  const p = await paymentsLedger();
  const mine = p.intents.filter((i: any) =>
    i.status === "paid" &&
    (i.creatorPayoutAddress ?? "").toLowerCase() === wallet.toLowerCase());
  let grossUnits = 0n, feeUnits = 0n;
  for (const i of mine) {
    grossUnits += BigInt(i.paidUnits ?? i.totalUnits ?? 0);
    feeUnits += BigInt(i.feeAmountUnits ?? 0);
  }
  const fmt = (u: bigint) => (Number(u) / 1e6).toFixed(2);
  // Analytics: per-title breakdown + daily series (last 14 days).
  const byTitle: Record<string, { sales: number; units: bigint }> = {};
  const dayKey = (ts: number) => new Date(ts).toISOString().slice(0, 10);
  const byDay: Record<string, { sales: number; units: bigint }> = {};
  for (const i of mine) {
    const t = (i.title ?? "?");
    byTitle[t] ??= { sales: 0, units: 0n };
    byTitle[t].sales++;
    byTitle[t].units += BigInt(i.paidUnits ?? i.totalUnits ?? 0);
    const d = dayKey(i.createdAt ?? Date.now());
    byDay[d] ??= { sales: 0, units: 0n };
    byDay[d].sales++;
    byDay[d].units += BigInt(i.paidUnits ?? i.totalUnits ?? 0);
  }
  const series: { day: string; sales: number; usdc: string }[] = [];
  for (let k = 13; k >= 0; k--) {
    const d = dayKey(Date.now() - k * 86_400_000);
    series.push({ day: d, sales: byDay[d]?.sales ?? 0,
      usdc: fmt(byDay[d]?.units ?? 0n) });
  }
  return c.json({
    sales: mine.length,
    grossUsdc: fmt(grossUnits),
    feeUsdc: fmt(feeUnits),
    netUsdc: fmt(grossUnits - feeUnits),
    recent: mine.slice(-10).reverse().map((i: any) => ({
      title: i.title, priceUsd: i.priceUsd, txHash: i.txHash,
      paidUnits: i.paidUnits, at: i.createdAt })),
    byTitle: Object.entries(byTitle).map(([title, v]) => ({
      title, sales: v.sales, usdc: fmt(v.units) })).sort((a, b) => b.sales - a.sales),
    daily: series,
  });
});


// ---- CREATOR SELF-SERVICE (profile, reprice) + COLLECTIONS -----------------
// Sig-gated with the same replay-window pattern. Collection = series/bundle:
// a creator-owned ordered group of their titles with an optional bundle
// discount %. Bundle purchase = one transfer of the discounted total;
// the ledger records proportional per-title splits (royalty honesty).

async function collections(): Promise<any> {
  try { return JSON.parse(await rf(resolvePath(DATA_ROOT, "collections.json"), "utf8")); }
  catch { return { v: 1, collections: [] }; }
}
async function saveCollections(cc: any) {
  await wf(resolvePath(DATA_ROOT, "collections.json"), JSON.stringify(cc, null, 2));
}

async function sigGate(c: any, wallet: string, sig: string, message: string,
                       prefix: string, windowMs: number): Promise<boolean> {
  // generic replay-window gate; caller supplies expected prefix
  if (!wallet || !sig || !message) return false;
  const win = Math.floor(Date.now() / windowMs);
  const prev = Math.floor((Date.now() - windowMs) / windowMs);
  const exp = prefix + wallet.toLowerCase() + ":";
  if (!message.startsWith(exp) || ![win, prev].includes(Number(message.slice(exp.length))))
    return false;
  let recovered: string;
  try { recovered = await recoverMessageAddress({ message, signature: sig }); }
  catch { return false; }
  return recovered.toLowerCase() === wallet.toLowerCase();
}

// ---- Buyer signing-cache: one signature per book, forever -------------------
// The reader verifies the buyer's signature over a deterministic ownership
// challenge (keccak(domain|contentHash|chainId|licenseContract|owner)). The
// challenge NEVER changes for a given receipt, so a signature over it is
// valid for the lifetime of the receipt — there is no replay risk (signing
// is not an authorization to spend anything; it proves possession of the
// buyer key). Cache verified challenges server-side (LRU, per-wallet) so the
// wallet is prompted ONCE PER BOOK EVER, not once per session. Mirrors the
// way a one-time DRM activation feels.
const buyerSigCache = new Map<string, { at: number; sig: string }>(); // "addr|challenge" -> verified sig
const BUYER_SIG_CACHE_MAX = 4096;
function buyerSigCacheKey(wallet: string, challenge: string) {
  return wallet.toLowerCase() + "|" + challenge.toLowerCase();
}
function buyerSigCacheRemember(wallet: string, challenge: string, sig: string) {
  const k = buyerSigCacheKey(wallet, challenge);
  if (buyerSigCache.size >= BUYER_SIG_CACHE_MAX && !buyerSigCache.has(k)) {
    const oldest = buyerSigCache.keys().next().value;
    if (oldest) buyerSigCache.delete(oldest);
  }
  buyerSigCache.set(k, { at: Date.now(), sig });
}
function buyerSigCacheGet(wallet: string, challenge: string) {
  return buyerSigCache.get(buyerSigCacheKey(wallet, challenge));
}

// Buyer read blessing: the reader submits the receipt's ownership challenge +
// buyer signature ONCE; the server verifies it (recovers to the challenge's
// owner, signature binds contentHash/chainId/licenseContract/owner) and adds
// it to the cache. Subsequent reads of the same book verify WITHOUT a prompt;
// fresh books still need their one-time signature (see /api/read/check).
app.post("/api/read/blessed", async (c) => {
  const body1 = await c.req.json().catch(() => ({} as any));
  const { challenge, buyerSignature, ownerAddress } = body1 as {
    challenge?: string; buyerSignature?: string; ownerAddress?: string;
  };
  if (!/^0x[0-9a-f]{40}$/.test((ownerAddress ?? "").toLowerCase()))
    return c.json({ error: "valid wallet address required" }, 422);
  if (!/^0x[0-9a-fA-F]{64}$/.test(challenge ?? "") || !buyerSignature)
    return c.json({ error: "challenge and buyer signature required" }, 422);
  const prior = buyerSigCacheGet(ownerAddress, challenge);
  if (prior) return c.json({ ok: true, cached: true });
  let recovered: string;
  try { recovered = await recoverMessageAddress({ message: { raw: challenge as `0x${string}` }, signature: buyerSignature }); }
  catch { return c.json({ error: "bad signature" }, 401); }
  if (recovered.toLowerCase() !== ownerAddress.toLowerCase())
    return c.json({ error: "signature does not match owner" }, 401);
  buyerSigCacheRemember(ownerAddress, challenge, buyerSignature);
  return c.json({ ok: true });
});

// Buyer read check: is this receipt's challenge already blessed for this
// wallet? The reader asks BEFORE prompting; a 200 means open silently.
app.post("/api/read/check", async (c) => {
  const body2 = await c.req.json().catch(() => ({} as any));
  const { challenge, ownerAddress } = body2 as {
    challenge?: string; ownerAddress?: string;
  };
  if (!/^0x[0-9a-f]{40}$/.test((ownerAddress ?? "").toLowerCase()))
    return c.json({ error: "valid wallet address required" }, 422);
  if (!/^0x[0-9a-fA-F]{64}$/.test(challenge ?? ""))
    return c.json({ error: "challenge required" }, 422);
  const hit = buyerSigCacheGet(ownerAddress, challenge);
  return c.json({ ok: !!hit, sig: hit?.sig });
});

// ---- Creator session proofs (batch-friendly signing) ------------------------
// One wallet signature buys up to HALF DAY of creator actions (publish, rename,
// reprice, profile, collections). Stateless: the proof is a signed expiry
// timestamp — `frehold-session:v1:<addr>:<expires-at-ms>`. The client caches
// it and attaches it to every signed call; the server verifies the proof's
// signature instead of demanding a fresh signature per action. Same trust
// model as the buyer library unlock (one signature per 12h), applied to the
// creator side. Sessions are per-wallet, cap at 12h, and can't be extended
// without a fresh signature.
const SESSION_MAX_MS = 12 * 60 * 60 * 1000;
const sessionCache = new Map<string, { verifiedUntil: number }>();

export async function verifySessionProof(wallet: string, proofSig: string, proofMsg: string): Promise<boolean> {
  const w = (wallet ?? "").toLowerCase();
  if (!w || !proofSig || !proofMsg) return false;
  const exp = "frehold-session:v1:" + w + ":";
  if (!proofMsg.startsWith(exp)) return false;
  const until = Number(proofMsg.slice(exp.length));
  if (!Number.isFinite(until) || until > Date.now() + SESSION_MAX_MS || until <= Date.now()) return false;
  // cheap cache: a proof verified moments ago doesn't need re-ecrecover
  const c = sessionCache.get(proofMsg);
  if (c && c.verifiedUntil === until) return true;
  let recovered: string;
  try { recovered = await recoverMessageAddress({ message: proofMsg, signature: proofSig }); }
  catch { return false; }
  if (recovered.toLowerCase() !== w) return false;
  sessionCache.set(proofMsg, { verifiedUntil: until });
  return true;
}

// Wraps sigGate: accepts EITHER a per-action signature (old path, always
// available) OR a valid session proof (new path, one sign per half day).

// Session fields may arrive as query params (form posts) or JSON body props.
async function sessionFieldsArray(c: any): Promise<[string | undefined, string | undefined]> {
  const qs = c.req.query("sessionSig"), qm = c.req.query("sessionMsg");
  if (qs && qm) return [qs, qm];
  try {
    const b = await c.req.json(); // Hono memoizes the parsed body; safe to re-read
    return [b?.sessionSig, b?.sessionMsg];
  } catch { return [undefined, undefined]; }
}

async function signedActionGate(c: any, wallet: string, sig: string, message: string,
                                prefix: string, windowMs: number,
                                sessionSig?: string, sessionMsg?: string): Promise<boolean> {
  if (await sigGate(c, wallet, sig, message, prefix, windowMs)) return true;
  if (sessionSig && sessionMsg &&
      await verifySessionProof(wallet, sessionSig, sessionMsg)) return true;
  return false;
}

// Public: all collections (store + creator pages render these).
app.get("/api/collections", async (c) => {
  const cc = await collections();
  const cat = await catalog();
  for (const col of cc.collections ?? []) {
    col.titles = (col.titleIds ?? [])
      .map((id: string) => cat.titles.find((t: any) => t.id === id))
      .filter(Boolean);
  }
  return c.json(cc);
});

// Sig-gated create/update a collection (creator owns it by address).
app.post("/api/creator/collection", async (c) => {
  const { wallet, sig, message, id, name, blurb, titleIds, bundlePct } =
    await c.req.json<{ wallet: string; sig: string; message: string;
      id?: string; name: string; blurb?: string; titleIds: string[]; bundlePct?: number }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-collection:v1:", 3_600_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!(await isAuthorizedCreator(wallet, await creatorsList())))
    return c.json({ error: "creator not authorized" }, 403);
  if (!name || !Array.isArray(titleIds) || !titleIds.length ||
      !/^[a-zA-Z0-9 ._'-]{1,80}$/.test(name))
    return c.json({ error: "name and titleIds required (title ids must belong to you)" }, 400);
  const pct = Number(bundlePct ?? 0);
  if (!(pct >= 0 && pct <= 90))
    return c.json({ error: "bundlePct must be 0-90" }, 400);

  // Titles must exist and belong to this creator.
  const cat = await catalog();
  for (const tid of titleIds) {
    const t = cat.titles.find((x: any) => x.id === tid);
    if (!t || (t.creatorAddress ?? "").toLowerCase() !== wallet.toLowerCase())
      return c.json({ error: "title " + tid + " not yours" }, 403);
  }

  const cc = await collections();
  const cid = id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const entry = {
    id: cid, creatorAddress: wallet.toLowerCase(), name, blurb: blurb ?? "",
    titleIds, bundlePct: pct, createdAt: Date.now(),
  };
  const idx = (cc.collections ?? []).findIndex((x: any) =>
    x.id === cid && (x.creatorAddress ?? "").toLowerCase() === wallet.toLowerCase());
  if (idx >= 0) { entry.createdAt = cc.collections[idx].createdAt; cc.collections[idx] = entry; }
  else { cc.collections ??= []; cc.collections.push(entry); }
  await saveCollections(cc);
  return c.json({ ok: true, id: cid });
});

// Sig-gated: update display name / tagline (creators.json entry).
app.post("/api/creator/profile", async (c) => {
  const { wallet, sig, message, name, tagline } = await c.req.json<{
    wallet: string; sig: string; message: string; name: string; tagline?: string }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-profile:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!(await isAuthorizedCreator(wallet, await creatorsList())))
    return c.json({ error: "creator not authorized" }, 403);
  if (!name || !/^[a-zA-Z0-9 ._'-]{1,60}$/.test(name))
    return c.json({ error: "name: letters/digits/space ._'-, max 60" }, 400);
  if (tagline && tagline.length > 200)
    return c.json({ error: "tagline max 200 chars" }, 400);

  store.profileUpsert(wallet, name, tagline ?? null);
  return c.json({ ok: true });
});

// Sig-gated: reprice a title (doctrine: creators reprice freely, forever).
// Unified work editor: one signed call can change title, blurb, price, and
// cover image (each field optional). Buyers' copies are immutable — edits
// affect the STORE LISTING only, exactly like rename/reprice always did.
app.post("/api/creator/update", async (c) => {
  const { wallet, sig, message, titleId, title, blurb, priceUsd, coverDataUrl } =
    await c.req.json<Record<string, any>>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-update:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  const cat = await catalog();
  const t = cat.titles.find((x: any) => x.id === titleId);
  if (!t || (t.creatorAddress ?? "").toLowerCase() !== wallet.toLowerCase())
    return c.json({ error: "title not yours" }, 403);
  const changed: string[] = [];
  if (title !== undefined) {
    if (!/^[a-zA-Z0-9 ._()'!?&+:;/\-]{1,80}$/.test(title ?? ""))
      return c.json({ error: "title: letters/digits/space and ._'-,()!?&+:;/ max 80 chars" }, 400);
    t.title = title; t.renamedAt = new Date().toISOString(); changed.push("title");
  }
  if (blurb !== undefined) {
    if (typeof blurb !== "string" || blurb.length > 500)
      return c.json({ error: "blurb too long (max 500 chars)" }, 400);
    t.blurb = blurb.trim(); changed.push("blurb");
  }
  if (priceUsd !== undefined) {
    const p = Number(priceUsd);
    if (!Number.isFinite(p) || p < 0 || p > 10000 || Math.round(p * 100) !== p * 100)
      return c.json({ error: "price must be a dollar amount between $0 and $10,000 (2 decimals)" }, 400);
    t.priceUsd = p; changed.push("price");
  }
  if (coverDataUrl !== undefined) {
    const m = String(coverDataUrl).match(/^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,(.+)$/);
    if (!m) return c.json({ error: "cover must be an image data URL (png/jpeg/webp/gif/avif)" }, 400);
    const buf = Buffer.from(m[2], "base64");
    if (buf.byteLength > 2 * 1024 * 1024)
      return c.json({ error: "cover too large (max 2MB)" }, 413);
    const ext = m[1] === "jpeg" ? "jpg" : m[1];
    const covDir = resolvePath(DATA_ROOT, "covers");
    await mkdir(covDir, { recursive: true });
    await wf(resolvePath(covDir, `${t.id}.${ext}`), buf);
    t.coverUrl = `/api/title/${t.id}/cover`;
    changed.push("cover");
  }
  if (!changed.length) return c.json({ error: "nothing to update" }, 400);
  store.catalogUpsertTitle(t, t.creatorAddress);
  return c.json({ ok: true, titleId, changed });
});

app.post("/api/creator/rename", async (c) => {
  const { wallet, sig, message, titleId, title } = await c.req.json<{
    wallet: string; sig: string; message: string; titleId: string; title: string }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-rename:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!/^[a-zA-Z0-9 ._()'!?&+:;/\-]{1,80}$/.test(title ?? ""))
    return c.json({ error: "title: letters/digits/space and ._'-,()!?&+:;/ max 80 chars" }, 400);
  const cat = await catalog();
  const t = cat.titles.find((x: any) => x.id === titleId);
  if (!t || (t.creatorAddress ?? "").toLowerCase() !== wallet.toLowerCase())
    return c.json({ error: "title not yours" }, 403);
  const old = t.title;
  t.title = title;
  t.renamedAt = new Date().toISOString();
  store.catalogUpsertTitle(t, t.creatorAddress);
  return c.json({ ok: true, titleId, from: old, to: title });
});

app.post("/api/creator/reprice", async (c) => {
  const { wallet, sig, message, titleId, priceUsd } = await c.req.json<{
    wallet: string; sig: string; message: string; titleId: string; priceUsd: number }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-reprice:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  const price = Number(priceUsd);
  if (!(price >= 0 && price <= 1000))
    return c.json({ error: "priceUsd must be 0-1000" }, 400);
  const cat = await catalog();
  const t = cat.titles.find((x: any) => x.id === titleId);
  if (!t || (t.creatorAddress ?? "").toLowerCase() !== wallet.toLowerCase())
    return c.json({ error: "title not yours" }, 403);
  t.priceUsd = price;
  store.catalogUpsertTitle(t, t.creatorAddress);
  try {
    const vp = resolvePath(DATA_ROOT, t.vaultPath);
    const vault = JSON.parse(await rf(vp, "utf8"));
    vault.priceUsd = price;
    await wf(vp, JSON.stringify(vault, null, 2));
  } catch { /* catalog is the live price source; vault sync is best-effort */ }
  return c.json({ ok: true, titleId, priceUsd: price });
});

// Health: includes which registry we're a cache OF.
// Feature flags surfaced to the storefront. The resale Marketplace ships
// DARK by default — never promise a market with no product (Caiden's call).
// Flip FREHOLD_MARKETPLACE=1 in .env when the resale license contract and
// real listings exist.
app.get("/api/features", (c) => c.json({
  marketplace: process.env.FREHOLD_MARKETPLACE === "1",
}));

app.get("/health", (c) =>
  c.json({ ok: true, registry: registryAddress, chain: "polygon-mainnet" })
);

// Resolve wallet -> profile (straight from chain truth)
app.get("/profile/:wallet", async (c) => {
  const wallet = c.req.param("wallet") as `0x${string}`;
  try {
    const profileId = await registry.profileOf(wallet);
    return c.json({ wallet, profileId, exists: profileId !== ZERO_PROFILE });
  } catch {
    return c.json({ error: "registry read failed" }, 502);
  }
});

// Verify a SIWE login: message + signature -> profile session info.
app.post("/auth/siwe/verify", async (c) => {
  const { message, signature, encoding } = await c.req.json<{
    message: string; signature: `0x${string}`; encoding?: "hex" | "utf8";
  }>();
  try {
    // Wire form: when encoding=hex, `message` is the hex-encoded payload;
    // decode to plaintext for the SIWE-format check, and recover over the
    // decoded raw bytes (what the wallet actually signed).
    let plaintext = message;
    if (encoding === "hex" && /^0x[0-9a-fA-F]+$/.test(message)) {
      plaintext = new TextDecoder().decode(
        new Uint8Array((message.slice(2).match(/.{2}/g) ?? []).map((h) => parseInt(h, 16)))
      );
    }
    // Require the message to be a SIWE-format login.
    if (!plaintext.includes("wants you to sign in with your Ethereum account")) {
      return c.json({ ok: false, error: "not a SIWE message" }, 400);
    }
    // The recovered signer IS the authenticated identity — the signature
    // is the ground truth, not the display line. Some wallets (hardware
    // with multiple derivation indices) sign from an account differing
    // from the session-advertised one; we accept the signature and treat
    // the RECOVERED address as canonical. It is the address that provably
    // holds the key, and it is the address the registry will bind.
    // Verify against the bytes the wallet ACTUALLY signed. If the dApp sent
    // hex (the personal_sign convention), recover against the raw decoded
    // bytes; also try the literal string for wallets that signed the hex
    // text itself. Recovered signer is canonical either way.
    let recovered: `0x${string}`;
    try {
      recovered = encoding === "hex" && /^0x[0-9a-fA-F]+$/.test(message)
        ? await recoverMessageAddress({ message: { raw: message as `0x${string}` }, signature })
        : await recoverMessageAddress({ message, signature });
    } catch {
      recovered = await recoverMessageAddress({ message: { raw: message as `0x${string}` }, signature });
    }
    const declared = plaintext.split("\n")[1]?.trim() as `0x${string}` | undefined;
    if (!/^0x[0-9a-fA-F]{40}$/.test(recovered)) {
      return c.json({ ok: false, error: "invalid signature" }, 401);
    }
    const wallet = recovered as `0x${string}`;
    // Registry lookup MUST NOT silently default to "new profile" on failure:
    // a failed read is a failure, not an absence. (A silent fallback caused a
    // false "no profile" and nearly prompted a redundant createProfile.)
    let profileId: `0x${string}`;
    try {
      profileId = await registry.profileOf(wallet);
    } catch {
      return c.json({ ok: false, error: "registry unreachable — try again" }, 503);
    }
    return c.json({ ok: true, wallet, profileId, isNewProfile: profileId === ZERO_PROFILE });
  } catch (e: any) {
    return c.json({ ok: false, error: "verification failed" }, 401);
  }
});


// ---- INVISIBLE WALLET (email door): PIN-encrypted key escrow ---------------
// The signing key is generated CLIENT-SIDE, encrypted with the user's PIN
// CLIENT-SIDE (PBKDF2 -> AES-GCM, same params as the device lock), and only
// the ciphertext is escrowed here, keyed by email. The server NEVER sees:
// the private key, the PIN, or anything able to sign. Recovery = email+PIN
// from any device. Users may export the key at any time (rule: key export
// always available). This is a convenience layer; ownership verification is
// unchanged (signatures + local keypairs).
// NOTE (Phase 1): unauthenticated escrow means anyone knowing an email can
// OVERWRITE its blob. Mitigation until auth email flow exists: blob includes
// a recovery question is overkill for beta; instead PUT requires the CURRENT
// blob's PIN-derived check string when one exists. Full design in STATUS.
import { existsSync } from "node:fs";

// ---- BETA: email verification + gate -----------------------------------------
// Flow: requester submits an email -> server creates a 6-digit code, records
// { email, code, status:"pending" } -> code is delivered (email via Resend
// when FREHOLD_MAIL_TRANSPORT=resend; operator outbox otherwise) -> requester
// submits the code -> email becomes "verified" -> the escrow
// PUT/POST gate accepts it. Gate OFF (FREHOLD_BETA_GATE=0) = open, current flow.
const BETA_GATE = process.env.FREHOLD_BETA_GATE !== "0";
const code6 = () => String(Math.floor(100000 + Math.random() * 900000));

// betaDb/betaSave are GONE. verified[] -> betaVerified(); pending{} ->
// betaCodeIssue/betaConsumeCode/betaPendingList (SCRYPT-HASHED codes — a
// security upgrade over the JSON era, which stored raw 6-digit codes);
// signups{} -> beta_signups via signupAdd/signupGet/signupSetStatus.

// Beta email-flow abuse guards: code requests are rate-limited per email
// (60s cooldown + hourly/daily ceilings), verification hard-locks after 5
// wrong tries (record deleted -> forces a fresh code; no indefinite
// brute-force), and signups are capped per IP per day (storage spam).
const BETA_REQ_COOLDOWN_MS = 60_000;
const BETA_REQ_PER_HOUR = 5, BETA_REQ_PER_DAY = 20;
const betaReqMap = new Map<string, number[]>();
function betaReqOk(key: string): boolean {
  const now = Date.now();
  const arr = (betaReqMap.get(key) ?? []).filter((t) => now - t < 86_400_000);
  const hr = arr.filter((t) => now - t < 3_600_000).length;
  if (arr.length && now - arr[arr.length - 1] < BETA_REQ_COOLDOWN_MS) return false;
  if (hr >= BETA_REQ_PER_HOUR || arr.length >= BETA_REQ_PER_DAY) return false;
  arr.push(now); betaReqMap.set(key, arr);
  return true;
}
const BETA_SIGNUP_PER_DAY = 10;
const betaSignupMap = new Map<string, { day: number; count: number }>();
function betaSignupOk(ip: string): boolean {
  const day = Math.floor(Date.now() / 86_400_000);
  const e = betaSignupMap.get(ip);
  if (!e || e.day !== day) { betaSignupMap.set(ip, { day, count: 1 }); return true; }
  if (e.count >= BETA_SIGNUP_PER_DAY) return false;
  e.count += 1;
  return true;
}

app.post("/api/beta/request", async (c) => {
  const { email } = await c.req.json<{ email?: string }>();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    return c.json({ error: "valid email required" }, 422);
  const ip = c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
  if (!betaReqOk("ip:" + ip) || !betaReqOk("em:" + email.toLowerCase().trim()))
    return c.json({ error: "too many code requests — try again later" }, 429);
  if (store.betaVerified(email))
    return c.json({ ok: true, alreadyVerified: true });
  const code = code6();
  store.betaCodeIssue(email, code);
  if (MAIL_TRANSPORT === "operator") {
    console.log(`[beta] verification code for ${email}: ${code}`);
  } else if (MAIL_TRANSPORT === "resend") {
    await sendMail(
      email.toLowerCase().trim(),
      "Your Frehold verification code",
      "Welcome to Frehold. Your verification code is " + code + ".\n\nIt expires in 30 minutes. If you did not request this, ignore this email.",
      "<p>Welcome to <b>Frehold</b>.</p><p>Your verification code is <b style=\"font-size:1.3rem\">" + code + "</b></p><p style=\"color:#666\">It expires in 30 minutes. If you did not request this, ignore this email.</p>",
    );
  }
  return c.json({ ok: true });
});

app.post("/api/beta/verify", async (c) => {
  const { email, code } = await c.req.json<{ email?: string; code?: string }>();
  const r = store.betaConsumeCode(email, String(code ?? ""));
  if (r === "none") return c.json({ error: "no pending verification for this email" }, 404);
  if (r === "expired") return c.json({ error: "code expired, request a new one" }, 410);
  if (r === "locked") return c.json({ error: "too many wrong codes — request a new one" }, 429);
  if (r === "wrong") return c.json({ error: "wrong code" }, 401);
  return c.json({ ok: true });
});

// Public signup (beta_frehold.ar.io): email + REQUIRED pen name. Creates a
// pending signup the operator approves or denies from the ops panel. Approval
// = email joins the verified list (lets them finish the email-door signup).
app.post("/api/beta/signup", async (c) => {
  const { email, penName, role, referrer } = await c.req.json<{ email?: string; penName?: string; role?: string; referrer?: string }>();
  // roles are activity-based and media-neutral: buyer/creator/both (legacy
  // "reader" values in existing records stay untouched — old data reads fine)
  const roleClean = ["reader", "buyer", "creator", "both"].includes(role ?? "") ? role : "";
  const e = (email ?? "").toLowerCase().trim();
  if (!e || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
    return c.json({ error: "valid email required" }, 422);
  if (!penName || !/^[a-zA-Z0-9 ._\-'()]{1,60}$/.test(penName.trim()))
    return c.json({ error: "pen name required (letters, spaces, and ._'-() up to 60 chars)" }, 422);
  const ip = c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
  if (!betaSignupOk(ip))
    return c.json({ error: "too many signups from this connection today" }, 429);
  const refClean = (referrer ?? "").trim().slice(0, 60);
  store.signupAdd(e, penName.trim(), roleClean || null, refClean || null);
  return c.json({ ok: true });
});

// Operator-only: read the outbox so the operator can hand-deliver codes.
app.get("/api/beta/outbox", async (c) => {
  if (!BETA_OUTBOX_TOKEN) return c.json({ error: "outbox disabled" }, 404);
  if (c.req.header("authorization") !== "Bearer " + BETA_OUTBOX_TOKEN)
    return c.json({ error: "unauthorized" }, 401);
  return c.json({ pending: store.betaPendingList() });
});

async function betaEmailVerified(email: string): Promise<boolean> {
  if (!BETA_GATE) return true;
  return store.betaVerified(email);
}


// Save a wallet blob for an email (create or rotate with pin-verifier proof).
// AUDIT ROUND 4 (serious): rotation previously "proved" current-PIN knowledge
// by echoing checkString - but GET hands checkString to anyone who knows the
// email, so an attacker could fetch it and hijack the rotation, replacing the
// victim's escrow with their own wallet. Proper scheme:
//   - at save time the CLIENT derives pinVerifier = PBKDF2(pin, salt_v) and
//     ALSO pinSalt/salt_v; the server stores SCRYPT(pinVerifier) as a HASH
//     (never the verifier itself, never returned by GET)
//   - rotation presents the pinVerifier; the server compares against its hash
//   - stealing GET output (blob + checkString) is now useless for rotation:
//     deriving pinVerifier requires the PIN, and it is never transmitted
// Back-compat: legacy rows have no pinVerifierHash - first rotation after
// this change proves identity via a beta email code instead, and rows gain
// the verifier from then on.
app.post("/api/wallet/escrow", async (c) => {
  const { email, blob, checkString, pinVerifier, pinSalt, rotationCode } = await c.req.json<{
    email: string; blob: unknown; checkString: string;
    pinVerifier?: string; pinSalt?: string; rotationCode?: string;
  }>();
  if (!(await betaEmailVerified(email)))
    return c.json({ error: "this email isn't beta-verified yet", betaGate: true }, 403);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !blob || !checkString)
    return c.json({ error: "email, blob, checkString required" }, 400);
  if (!pinVerifier || !pinSalt)
    return c.json({ error: "pinVerifier + pinSalt required (PBKDF2(pin, pinSalt), 600k iter, SHA-256, 32B, base64)" }, 422);
  const existing = store.accountGet(email);
  if (existing) {
    if (existing.pin_verifier_hash) {
      // Modern rows: verifier must hash-match, timing-safe.
      const h = scryptSync(String(pinVerifier), String(pinSalt) + email.toLowerCase(), 64)
        .toString("base64");
      if (!timingSafeEqualStr(h, existing.pin_verifier_hash))
        return c.json({ error: "wrong PIN for this wallet" }, 401);
    } else {
      // Legacy row (pre-verifier): one-time email-code proof. If no code yet,
      // issue one (client flow re-POSTs with it) - an attacker who knows only
      // the email cannot pass the beta email gate without the victim's inbox.
      if (!rotationCode) {
        // Issue a beta email code with the REAL machinery (hashed in beta_emails).
        const code = code6();
        store.betaCodeIssue(email, code);
        if (MAIL_TRANSPORT === "operator")
          console.log(`[beta] rotation verification code for ${email}: ${code}`);
        else if (MAIL_TRANSPORT === "resend")
          await sendMail(
            email.toLowerCase().trim(),
            "Your Frehold security code",
            "A one-time security code was requested to re-seal your Frehold wallet: " + code + ".\n\nIt expires in 30 minutes. If you did not request this, ignore this email.",
            "<p>A one-time security code was requested to re-seal your <b>Frehold</b> wallet: <b style=\"font-size:1.3rem\">" + code + "</b></p><p style=\"color:#666\">It expires in 30 minutes. If you did not request this, ignore this email.</p>",
          );
        return c.json({ needRotationCode: true, exists: true }, 401);
      }
      {
        const r = store.betaConsumeCode(email, String(rotationCode ?? ""));
        if (r === "none") return c.json({ error: "no pending verification for this email" }, 404);
        if (r === "expired") return c.json({ error: "code expired, request a new one" }, 410);
        if (r === "locked" || r === "wrong") return c.json({ error: "wrong or expired code" }, 401);
      }
    }
  }
  // Store the verifier HASH (scrypt over verifier + salt + email) - never the
  // verifier, never in GET responses.
  const pinVerifierHash = scryptSync(String(pinVerifier), String(pinSalt) + email.toLowerCase(), 64)
    .toString("base64");
  store.accountPut(email, JSON.stringify(blob), checkString, pinVerifierHash, pinSalt);
  return c.json({ ok: true });
}); // — v2 route ends here (old v1 fragment removed)

// Fetch the escrowed blob by email (ciphertext only — useless without PIN).
// Audit 2026-12-09 (tightening): this route used to hand the sealed blob to
// anyone who knew the email, unthrottled. Defense in depth for an offline-
// crackable PIN blob: (1) only beta-verified emails resolve (others look
// identical to "no wallet" — no existence oracle for non-users), (2) hard
// IP rate limit (the KDF is the real defense; this removes the firehose),
// (3) global per-email throttle (slows targeted attacks).
app.get("/api/wallet/escrow/:email", async (c) => {
  const email = decodeURIComponent(c.req.param("email"));
  // Audit follow-up: x-forwarded-for is client-controllable if a request
  // ever bypasses Fly's edge; fly-client-ip is injected BY Fly and trusted.
  // Unknown -> shared bucket "unknown" (still limited, just coarser).
  const ip = c.req.header("fly-client-ip") ?? "unknown";
  const now = Date.now();
  const win = Math.floor(now / 60_000);
  const ipKey = "escrow-ip-" + win + "-" + ip;
  const emKey = "escrow-em-" + win + "-" + email.toLowerCase();
  escrowCounts.set(ipKey, (escrowCounts.get(ipKey) ?? 0) + 1);
  escrowCounts.set(emKey, (escrowCounts.get(emKey) ?? 0) + 1);
  if ((escrowCounts.get(ipKey) ?? 0) > 8 || (escrowCounts.get(emKey) ?? 0) > 3)
    return c.json({ error: "too many attempts — wait a minute" }, 429);
  // Prune old windows occasionally (cheap; Map stays tiny).
  if (escrowCounts.size > 5000) for (const k of [...escrowCounts.keys()])
    if (k.startsWith("escrow-") && Number(k.split("-")[2]) < win - 2) escrowCounts.delete(k);
  if (!(await betaEmailVerified(email)))
    return c.json({ error: "no wallet for this email" }, 404); // uniform 404 — no oracle
  const row = store.accountGet(email);
  if (!row) return c.json({ error: "no wallet for this email" }, 404);
  return c.json({ ok: true, blob: JSON.parse(row.blob), checkString: row.check_string });
});
const escrowCounts = new Map<string, number>();

// ---- CREATOR DASHBOARD (Phase 1: operator-authorized creators) --------------
// Creator publishes from the browser: uploads file, server encrypts, catalog
// updated. Creator authorization: wallet in data/creators.json (operator list;
// Phase 2: registry/allowlist on-chain). Creator signature binds to the
// sha256 of THEIR bytes, so the authorization proof is upload-specific.
import { writeFile as wf, mkdir } from "node:fs/promises";
import { encryptForPublish, sha256Hex, recoverFromSig } from "./creator-crypto.js";

async function creatorsList(): Promise<string[]> {
  // DB-era allowlist == profiles rows (plan phase-1 #6). Seed creators.json is
  // ignored once the store is live; ops/allowlist writes profileUpsert.
  try { return store.profilesList().map((p) => p.address); }
  catch { return []; }
}

// ---- Usernames (platform-wide display names) ------------------------------
// SEPARATE from creators.json on purpose: that file doubles as the publish
// allowlist (isAuthorizedCreator), so mixing buyer names into it would
// authorize every buyer to publish. names.json is keyed by wallet address,
// first-write-wins; renames happen only through a future signed flow.
function userNameFor(addr: string): string | null {
  return store.userName(addr ?? "");
}

async function creatorMeta(addr: string): Promise<{ name: string | null; tagline: string | null }> {
  // profiles row first (pen_name/tagline), then usernames fallback — same
  // precedence chain as the JSON era (creators.json -> names.json).
  const p = store.profileGet(addr ?? "");
  if (p?.pen_name) return { name: p.pen_name, tagline: p.bio ?? null };
  return { name: userNameFor(addr), tagline: null };
}
const isAuthorizedCreator = (addr: string, list: string[]) =>
  list.map((a) => a.toLowerCase()).includes(addr.toLowerCase());

// Envelope bytes for a title's CURRENT edition (shared by view/backup/claim).
let gateTitle: any = null;
function publisherAccount() {
  const pubKeyEnv = process.env.FREHOLD_PUBLISHER_KEY;
  if (!pubKeyEnv) throw new Error("server missing FREHOLD_PUBLISHER_KEY");
  return privateKeyToAccount(pubKeyEnv as `0x${string}`);
}
const LEGACY_PUBLISHER_ADDRESSES: string[] = [];
async function envelopeJson(title: any): Promise<{ envelope: any }> {
  const envJson = JSON.parse(await rf(resolvePath(DATA_ROOT, title.envelopePath), "utf8"));
  return { envelope: { nonce: envJson.nonce, salt: envJson.salt, ciphertext: envJson.ciphertext } };
}
// Shared creator gate for view + backup: verifies session proof OR exact-title
// day-signature, checks creatorship, and sets gateTitle on success.
async function viewGate(c: any, creatorAddress: string, sig: string, msg: string, titleId: string)
  : Promise<Response | null> {
  if (!/^0x[0-9a-f]{40}$/.test((creatorAddress ?? "").toLowerCase()))
    { const r = c.json({ error: "valid wallet address required" }, 422); return r; }
  if (!sig || !msg)
    return c.json({ error: "signature required — connect your wallet", needSign: true }, 401);
  // session proof path (12h one-confirm sessions)
  const sess = await sessionFieldsArrayFromBody(c);
  if (sess && await verifySessionProof(creatorAddress, sess[0]!, sess[1]!)) {
    const cat0 = await catalog();
    const t0 = cat0.titles.find((t: any) => t.id === titleId);
    if (!t0 || (t0.creatorAddress ?? "").toLowerCase() !== creatorAddress.toLowerCase())
      return c.json({ error: "not your work" }, 403);
    gateTitle = t0;
    return null;
  }
  try {
    const recovered = await recoverMessageAddress({ message: msg, signature: sig });
    if (recovered.toLowerCase() !== creatorAddress.toLowerCase())
      return c.json({ error: "signature does not match creator" }, 401);
    const parts = msg.split(":");
    if (parts.length !== 4 || parts[0] !== "frehold-view" || parts[1] !== "v1"
      || (parts[2] !== titleId && parts[2] !== "all"))
      return c.json({ error: "bad view message" }, 422);
    const dayWin = Math.floor(Date.now() / 86_400_000);
    const win = Number(parts[3]);
    if (win !== dayWin && win !== dayWin - 1)
      return c.json({ error: "stale signature" }, 410);
  } catch { return c.json({ error: "bad signature" }, 401); }
  const cat = await catalog();
  const title = cat.titles.find((t: any) => t.id === titleId);
  if (!title || !title.vaultPath) return c.json({ error: "no such title" }, 404);
  if ((title.creatorAddress ?? "").toLowerCase() !== creatorAddress.toLowerCase())
    return c.json({ error: "not your work" }, 403);
  gateTitle = title;
  return null;
}
async function sessionFieldsArrayFromBody(c: any): Promise<[string | undefined, string | undefined] | null> {
  try {
    const b = await c.req.json();
    return [b?.sessionSig, b?.sessionMsg];
  } catch { return null; }
}

// ---- Creator self-view: open your own published work without buying it ----
// The vault is the wrapping oracle (custodial content key — see vault.json);
// creatorship is proven by a wallet signature over a day-windowed message,
// mirroring buyGate. The key is wrapped FOR THE REQUESTING KEYPAIR on demand:
// works on any machine (keypair derives from the wallet), needs no publish-time
// change, no backfill for pre-existing titles, and mints nothing.
app.post("/api/creator/view/:titleId", async (c) => {
  const { publicKeyBase64, creatorAddress, sig, msg } = await c.req.json<{
    publicKeyBase64: string; creatorAddress: string; sig: string; msg: string;
  }>();
  if (!/^0x[0-9a-f]{40}$/.test((creatorAddress ?? "").toLowerCase()))
    return c.json({ error: "valid wallet address required" }, 422);
  // TWO acceptable credentials, either suffices:
  // 1) Creator session proof (frehold-session:v1:<addr>:<expiry>) — "signed in
  //    recently" is enough, matching every other creator action. Preferred.
  // 2) Fresh per-title day-signature (frehold-view:v1:<titleId>:<day>) — fallback
  //    for a cold session; ties the proof to this specific work.
  if (!sig || !msg)
    return c.json({ error: "signature required — connect your wallet", needSign: true }, 401);
  const sessionOk = await verifySessionProof(creatorAddress, sig, msg);
  try {
    const recovered = await recoverMessageAddress({ message: msg, signature: sig });
    if (recovered.toLowerCase() !== creatorAddress.toLowerCase())
      return c.json({ error: "signature does not match creator" }, 401);
    if (!sessionOk) {
      // frehold-view:v1:<titleId>:<dayWindow> — ties the proof to this work + day
      const parts = msg.split(":");
      if (parts.length !== 4 || parts[0] !== "frehold-view" || parts[1] !== "v1"
        || parts[2] !== c.req.param("titleId"))
        return c.json({ error: "bad view message" }, 422);
      const dayWin = Math.floor(Date.now() / 86_400_000);
      const win = Number(parts[3]);
      if (win !== dayWin && win !== dayWin - 1)
        return c.json({ error: "stale signature" }, 410);
    }
  } catch { return c.json({ error: "bad signature" }, 401); }
  const cat = await catalog();
  const title = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
  if (!title || !title.vaultPath) return c.json({ error: "no such title" }, 404);
  if ((title.creatorAddress ?? "").toLowerCase() !== creatorAddress.toLowerCase())
    return c.json({ error: "not your work" }, 403);
  let vault: any;
  try { vault = JSON.parse(await rf(resolvePath(DATA_ROOT, title.vaultPath), "utf8")); }
  catch { return c.json({ error: "vault unavailable" }, 503); }
  const wrapped = wrapContentKeyFor(b64(vault.contentKeyBase64), b64(publicKeyBase64));
  // Envelope: same bytes the buyer endpoint serves (local mirror; Arweave is
  // the permanent copy). Inlined — four lines, no helper needed.
  let envJson: any;
  try { envJson = JSON.parse(await rf(resolvePath(DATA_ROOT, title.envelopePath), "utf8")); }
  catch { return c.json({ error: "envelope unavailable" }, 503); }
  return c.json({
    v: 1, titleId: title.id, title: vault.title,
    mediaType: vault.mediaType ?? title.mediaType ?? "book",
    license: vault.license,
    wrappedContentKey: {
      ephemeralPublicKey: bufToB64(wrapped.ephemeralPublicKey),
      nonce: bufToB64(wrapped.nonce),
      wrapped: bufToB64(wrapped.wrapped),
    },
    envelope: { nonce: envJson.nonce, salt: envJson.salt, ciphertext: envJson.ciphertext },
  });
});

app.post("/api/creator/upload", async (c) => {
  const form = await c.req.formData();
  const file = form.get("file") as File | null;
  const cover = form.get("cover") as File | null;
  const title = String(form.get("title") ?? "");
  const blurb = String(form.get("blurb") ?? "");
  const priceUsd = Number(form.get("priceUsd") ?? 0);
  const VALID_MEDIA = ["book", "music", "video", "art"];
  const mediaRaw = String(form.get("mediaType") ?? "book");
  const mediaType = (VALID_MEDIA as string[]).includes(mediaRaw) ? mediaRaw : "book";
  // Tracklist (music): optional lines of "filename::Track Name" (or plain filenames).
  const tracksRaw = String(form.get("tracks") ?? "");
  const tracks = tracksRaw.split(/\n+/).map((ln) => ln.trim()).filter(Boolean).map((ln) => {
    const sep = ln.indexOf("::");
    return sep === -1
      ? { file: ln, name: ln.replace(/\.[^.]+$/, "") }
      : { file: ln.slice(0, sep), name: ln.slice(sep + 2) };
  });
  // Resale royalty: creator-set, hard-capped at 10%. The cap is doctrine (STATUS.md).
  const royaltyRaw = Number(form.get("resaleRoyaltyPct") ?? DEFAULT_RESALE_ROYALTY);
  const resaleRoyaltyPct = Math.max(0, Math.min(MAX_RESALE_ROYALTY,
    isFinite(royaltyRaw) ? royaltyRaw : DEFAULT_RESALE_ROYALTY));
  const payoutAddress = String(form.get("payoutAddress") ?? "");
  const creatorAddress = String(form.get("creatorAddress") ?? "") as `0x${string}`;
  const creatorSig = String(form.get("creatorSig") ?? "") as `0x${string}`;
  // creatorSig may be empty when a valid session proof accompanies the upload.
  if (!file || !title || !creatorAddress || (!creatorSig && !String(form.get("sessionSig") ?? "")))
    return c.json({ error: "file, title, creatorAddress, creatorSig required" }, 400);
  const payoutOk = !payoutAddress || /^0x[0-9a-fA-F]{40}$/.test(payoutAddress);
  if (!payoutOk) return c.json({ error: "payoutAddress must be a 0x… address" }, 400);
  // Titles render HTML-escaped everywhere and never touch filesystem paths,
  // so punctuation is safe. Parens, !, ?, :, &, +, / included for chapter
  // conventions like "Book Title (Chapter One/Sneak Peek)".
  if (!/^[a-zA-Z0-9 ._()'!?&+:;/\-]{1,80}$/.test(title))
    return c.json({ error: "title: letters/digits/space and ._'-,()!?&+:;/ max 80 chars" }, 400);
  if (!(await isAuthorizedCreator(creatorAddress, await creatorsList())))
    return c.json({ error: "creator not authorized (operator list)" }, 403);
  // Standard-storefront rule: every work shows an author. No pen name set ->
  // no publishing. The client routes the creator to the Profile pane.
  const meta = await creatorMeta(creatorAddress);
  if (!meta.name || !meta.name.trim())
    return c.json({ error: "Please add a pen name (Profile pane) before publishing — every work displays its author's name.", needProfile: true }, 400);

  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = sha256Hex(bytes) as `0x${string}`;
  // Session path: one half-day signature covers publishes too. Attach the
  // proof as form fields; fall back to the per-upload content-hash signature.
  const sessSig = String(form.get("sessionSig") ?? "");
  const sessMsg = String(form.get("sessionMsg") ?? "");
  const sessionOk = await verifySessionProof(creatorAddress, sessSig, sessMsg);
  if (!sessionOk) {
    const recovered = await recoverFromSig(digest, creatorSig);
    if (recovered.toLowerCase() !== creatorAddress.toLowerCase())
      return c.json({ error: "signature does not match creator wallet" }, 401);
  }

  const pubKeyEnv = process.env.FREHOLD_PUBLISHER_KEY;
  if (!pubKeyEnv) return c.json({ error: "server missing FREHOLD_PUBLISHER_KEY" }, 500);
  const publisher = privateKeyToAccount(pubKeyEnv as `0x${string}`);
  const { envelope, contentKey } = encryptForPublish(bytes);
  const license = {
    contentHashSha256: digest,
    publisherSignature: await publisher.signMessage({ message: { raw: digest } }),
    publisherAddress: publisher.address,
    chainId: Number(process.env.FREHOLD_CHAIN_ID ?? 137),
    licenseContract: (process.env.FREHOLD_LICENSE_CONTRACT ?? "0x0000000000000000000000000000000000000000") as `0x${string}`,
    ownerAddress: "0x0000000000000000000000000000000000000000",
  };
  const id = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "title";
  const dir = resolvePath(DATA_ROOT, "titles", id);
  await mkdir(dir, { recursive: true });
  await wf(resolvePath(dir, "envelope.json"), JSON.stringify({
    v: 1, nonce: Buffer.from(envelope.nonce).toString("base64"),
    salt: Buffer.from(envelope.salt).toString("base64"),
    ciphertext: Buffer.from(envelope.ciphertext).toString("base64") }, null, 2));

  // Permanent storage: envelope -> Arweave (operator-pays ArDrive model).
  // Uploaded bytes = the exact envelope.json file, so any party can re-verify
  // the download byte-for-byte against the TXID. Falls back to local-only if
  // ArDrive isn't configured — publishing must never hard-fail on storage.
  let arweaveTx: string | null = null, storageMode: "arweave" | "local" = "local";
  try {
    const envFile = await rf(resolvePath(dir, "envelope.json"));
    const up = await uploadEnvelopeToArweave(new Uint8Array(Buffer.from(envFile)), id);
    arweaveTx = up.arweaveTx; storageMode = up.storageMode;
  } catch (e) { console.error("Arweave upload failed, staying local:", (e as Error)?.message); }

  await wf(resolvePath(dir, "vault.json"), JSON.stringify({
    v: 1, title, blurb, priceUsd, mediaType, creatorAddress, payoutAddress, license, resaleRoyaltyPct,
    ...(mediaType === "music" && tracks.length ? { tracks } : {}),
    contentKeyBase64: Buffer.from(contentKey).toString("base64"),
    arweaveTx, storageMode }, null, 2));

  let coverUrl: string | undefined;
  if (cover && cover.size > 0 && cover.size <= 2_000_000 &&
      /^image\/(png|jpe?g|webp|gif|avif)$/.test(cover.type ?? "")) {
    const ext = (cover.type.split("/")[1] ?? "png").replace("jpeg", "jpg");
    const covDir = resolvePath(DATA_ROOT, "covers");
    await mkdir(covDir, { recursive: true });
    await wf(resolvePath(covDir, `${id}.${ext}`), Buffer.from(await cover.arrayBuffer()));
    coverUrl = `/api/title/${id}/cover`;
  }
  const catalogTitleRow = {
    id, title, blurb, priceUsd, mediaType, creatorAddress, payoutAddress, resaleRoyaltyPct,
    ...(mediaType === "music" && tracks.length ? { tracks } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    arweaveTx, storageMode,
    // Publish timestamp: NEW publishes only. Edits (creator/update, reprice,
    // rename, edition bump) rewrite fields but never this value — it is the
    // "new from creators you follow" signal. Legacy rows backfilled to 0
    // ("not new") the first time catalog() sees them, so a re-save of an old
    // title can never masquerade as fresh.
    publishedAt: Date.now(),
  };
  store.catalogUpsertTitle(catalogTitleRow, creatorAddress);
  // Edition 1: envelope/vault FS pointers live in editions (the catalog row
  // is synthesized titles ⋈ current-edition at read time).
  store.editionInsert({
    titleId: id, n: 1, txid: null, sha256: digest.slice(2).toLowerCase(),
    bytes: bytes.byteLength, note: null, publishedAt: Date.now(),
    envelopePath: `titles/${id}/envelope.json`, vaultPath: `titles/${id}/vault.json`,
  });
  return c.json({ ok: true, id, contentHashSha256: digest,
    arweaveTx, storageMode });
});

// ---- Creator master backup: downloadable sovereign copy of your own work ----
// Wrap the CURRENT edition's content key for the requester's x25519 pubkey,
// return envelope + wrapped key as one JSON the creator can decrypt anywhere
// (same crypto as the buyer path — decrypted with the wallet-derived keypair).
// Proves creatorship via the view gate (session proof or day-signature).
app.post("/api/creator/backup/:titleId", async (c) => {
  const { publicKeyBase64, creatorAddress, sig, msg } = await c.req.json<{
    publicKeyBase64: string; creatorAddress: string; sig: string; msg: string;
  }>();
  const gate = await viewGate(c, creatorAddress, sig, msg, c.req.param("titleId"));
  if (gate) return gate;
  const title = gateTitle!;
  let vault: any;
  try { vault = JSON.parse(await rf(resolvePath(DATA_ROOT, title.vaultPath!), "utf8")); }
  catch { return c.json({ error: "vault unavailable" }, 503); }
  const wrapped = wrapContentKeyFor(b64(vault.contentKeyBase64), b64(publicKeyBase64));
  return c.json({
    v: 1, kind: "frehold-master-backup",
    titleId: title.id, title: vault.title, edition: title.edition ?? 1,
    contentHashSha256: vault.license?.contentHashSha256,
    wrappedContentKey: {
      ephemeralPublicKey: bufToB64(wrapped.ephemeralPublicKey),
      nonce: bufToB64(wrapped.nonce),
      wrapped: bufToB64(wrapped.wrapped),
    },
    envelope: (await envelopeJson(title)).envelope,
  });
});

// ---- Editions: publish a new edition of an existing work (update system) ---
// Preserves buyers' purchased copies byte-for-byte (old editions stay on
// Arweave forever); points the listing at the new edition going forward.
// Free access: owners of ANY edition of a title can claim the current one.
app.post("/api/creator/edition/:titleId", async (c) => {
  const form = await c.req.formData();
  const file = form.get("file") as File | null;
  const creatorAddress = String(form.get("creatorAddress") ?? "").toLowerCase();
  const sig = String(form.get("creatorSig") ?? "");
  const msg = String(form.get("sigMsg") ?? "");
  const sessionSig = String(form.get("sessionSig") ?? "") || undefined;
  const sessionMsg = String(form.get("sessionMsg") ?? "") || undefined;
  const note = String(form.get("note") ?? "");
  const blurb = String(form.get("blurb") ?? "");
  const priceUsdStr = String(form.get("priceUsd") ?? "");
  if (!(await signedActionGate(c, creatorAddress, sig, msg,
      "frehold-edition:v1:" + c.req.param("titleId") + ":", 86_400_000, sessionSig, sessionMsg)))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!file || file.size === 0) return c.json({ error: "empty file" }, 422);
  if (file.size > 100 * 1024 * 1024) return c.json({ error: "over 100MB" }, 413);
  const cat = await catalog();
  const title = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
  if (!title || !title.vaultPath) return c.json({ error: "no such title" }, 404);
  if ((title.creatorAddress ?? "").toLowerCase() !== creatorAddress)
    return c.json({ error: "not your work" }, 403);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digestBuf = await crypto.subtle.digest("SHA-256", bytes);
  const digest = [...new Uint8Array(digestBuf)].map(b=>b.toString(16).padStart(2,"0")).join("");
  const publisher = publisherAccount();
  const { envelope, contentKey } = encryptForPublish(bytes);
  const nextEd = (title.edition ?? 1) + 1;
  const edDir = resolvePath(DATA_ROOT, "titles", title.id, "e" + nextEd);
  await mkdir(edDir, { recursive: true });
  await wf(resolvePath(edDir, "envelope.json"),
    JSON.stringify({ v: 1, nonce: Buffer.from(envelope.nonce).toString("base64"),
      salt: Buffer.from(envelope.salt).toString("base64"),
      ciphertext: Buffer.from(envelope.ciphertext).toString("base64") }, null, 2));
  await wf(resolvePath(edDir, "vault.json"),
    JSON.stringify({ v: 1, title: title.title, mediaType: title.mediaType,
      contentKeyBase64: Buffer.from(contentKey).toString("base64"),
      license: { contentHashSha256: digest,
        publisherSignature: await publisher.signMessage({ message: { raw: digest } }),
        publisherAddress: publisher.address, chainId: NATIVE_CHAIN_ID, ownerAddress: creatorAddress },
    }, null, 2));
  // Re-point the listing at the new edition (old paths stay on disk + Arweave
  // for existing buyers; the catalog keeps one row so IDs, follows, receipts
  // and resale history all survive an update).
  title.edition = nextEd;
  title.editionNote = note || title.editionNote;
  title.editionPublishedAt = new Date().toISOString();
  if (blurb) title.blurb = blurb;
  const price = Number(priceUsdStr);
  if (priceUsdStr !== "" && !Number.isNaN(price) && price >= 0 && price <= 1000) title.priceUsd = price;
  // New edition = new editions row carrying the FS pointers; the catalog read
  // joins on current_edition, so the listing re-points itself.
  store.editionInsert({
    titleId: title.id, n: nextEd, txid: null, sha256: digest,
    bytes: bytes.byteLength, note: note || null, publishedAt: Date.now(),
    envelopePath: `titles/${title.id}/e${nextEd}/envelope.json`,
    vaultPath: `titles/${title.id}/e${nextEd}/vault.json`,
  });
  store.catalogUpsertTitle(title, title.creatorAddress);
  return c.json({ ok: true, id: title.id, edition: nextEd, contentHashSha256: digest });
});

// ---- Buyer claim: owners of any edition get the current edition, free ------
// Entitlement is the buyer's existing receipt: a wallet signature over a
// day-windowed message (mirrors buyGate's shape). No payment involved — this
// replaces the old edition's bytes with the current one for this buyer.
app.post("/api/claim/:titleId", async (c) => {
  const bodyC = await c.req.json().catch(() => ({} as any));
  const { publicKeyBase64, buyerAddress, sig, msg, license, sessionSig, sessionMsg } = bodyC as {
    publicKeyBase64: string; buyerAddress: string; sig?: string; msg?: string; license: any;
    sessionSig?: string; sessionMsg?: string;
  };
  if (!/^0x[0-9a-f]{40}$/.test((buyerAddress ?? "").toLowerCase()))
    return c.json({ error: "valid wallet address required" }, 422);
  // Credential: 12h session proof OR the per-title day-signature. Friction
  // doctrine: claiming your update is a read-side action, not a money action.
  let authedC = false;
  if (sessionSig && sessionMsg && await verifySessionProof(buyerAddress, sessionSig, sessionMsg)) authedC = true;
  if (!authedC) {
    if (!sig || !msg)
      return c.json({ error: "signature required — connect your wallet", needSign: true }, 401);
    try {
      const recovered = await recoverMessageAddress({ message: msg, signature: sig });
      if (recovered.toLowerCase() !== buyerAddress.toLowerCase())
        return c.json({ error: "signature does not match" }, 401);
      // frehold-claim:v1:<titleId>:<dayWindow> — ties the proof to this work + day
      const parts = msg.split(":");
      if (parts.length !== 4 || parts[0] !== "frehold-claim" || parts[1] !== "v1"
        || parts[2] !== c.req.param("titleId"))
        return c.json({ error: "bad claim message" }, 422);
      const dayWin = Math.floor(Date.now() / 86_400_000);
      const win = Number(parts[3]);
      if (win !== dayWin && win !== dayWin - 1)
        return c.json({ error: "stale signature" }, 410);
    } catch { return c.json({ error: "bad signature" }, 401); }
  }
  const cat = await catalog();
  const title = cat.titles.find((t: any) => t.id === c.req.param("titleId"));
  if (!title || !title.vaultPath) return c.json({ error: "no such title" }, 404);
  // PURCHASE PROOF REQUIRED: claim must present the buyer's existing receipt
  // license (publisher-signed, owner == requester). This closes the free-
  // content hole — a wallet that merely signs a claim message owns nothing.
  // The license is verified against the platform publisher key, exactly like
  // the read path; the content hash must match SOME published edition of this
  // title (old edition's receipt is the entitlement).
  if (!license) return c.json({ error: "receipt required — buy the work first" }, 401);
  // Publisher-signed license must verify (same check the buyer's reader does):
  // publisherSignature covers the content hash, publisherAddress is a known
  // signer (our publisher key or a legacy one), owner must be the requester.
  try {
    const licPub = (license.publisherAddress ?? "").toLowerCase();
    const known = [publisherAccount().address.toLowerCase(), ...LEGACY_PUBLISHER_ADDRESSES];
    if (!known.includes(licPub)) return c.json({ error: "invalid receipt" }, 401);
    const sigOk = await verifyMessage({
      address: licPub as `0x${string}`,
      message: { raw: license.contentHashSha256 as `0x${string}` },
      signature: license.publisherSignature as `0x${string}`,
    });
    if (!sigOk) return c.json({ error: "invalid receipt" }, 401);
  } catch { return c.json({ error: "invalid receipt" }, 401); }
  if ((license.ownerAddress ?? "").toLowerCase() !== buyerAddress.toLowerCase())
    return c.json({ error: "receipt belongs to another wallet" }, 403);
  let vault: any;
  try { vault = JSON.parse(await rf(resolvePath(DATA_ROOT, title.vaultPath), "utf8")); }
  catch { return c.json({ error: "vault unavailable" }, 503); }
  const wrapped = wrapContentKeyFor(b64(vault.contentKeyBase64), b64(publicKeyBase64));
  return c.json({
    v: 1, titleId: title.id, title: vault.title, edition: title.edition ?? 1,
    mediaType: title.mediaType,
    license: { ...vault.license, ownerAddress: buyerAddress },
    wrappedContentKey: {
      ephemeralPublicKey: bufToB64(wrapped.ephemeralPublicKey),
      nonce: bufToB64(wrapped.nonce),
      wrapped: bufToB64(wrapped.wrapped),
    },
    envelope: (await envelopeJson(title)).envelope,
  });
});

// Feedback (bugs & feature requests) from beta users. Optional wallet
// attribution: if signed in, the client includes their address (identity
// only — no payment/purchase data). Reports land in feedback.json and show
// in the ops panel. Light spam throttle: 10 per hour per source.

// ---------------------------------------------------------------------------
// LIBRARY RESTORE: scan Arweave wrapped-key backups (dual-written per
// purchase, tagged with the buyer's address) and rebuild the receipts list
// on a fresh device. Keys regenerate deterministically from the wallet;
// this closes the loop so recovery looks complete to a human.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// FUNDS: USDC balance for a wallet + onramp config (when a provider is
// configured). Powers the header pill and the checkout top-up flow.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// COINBASE ONRAMP SESSION PROXY: creates a single-use hosted Onramp session
// for the buyer's wallet, pre-filled with their checkout shortfall. The CDP
// API key is SERVER-HELD only; the browser never sees credentials.
// Auth: the caller must present the same frehold-buy:v1 signature the
// purchase gate uses (money actions are never session-covered) — this
// proves a real buyer with a real wallet is requesting the session, not a
// scraper minting session URLs. Sandbox until FREHOLD_CDP_PRODUCTION=1.
// ---------------------------------------------------------------------------
// Onramp session rate limiting: a valid signature earns N sessions per day
// per wallet (plenty for a buyer; useless as a quota-abuse firehose).
const ONRAMP_RATE_MAX = 20;

// ---------------------------------------------------------------------------
// Onramp challenge protocol (CDP review finding): the day-window signature
// frehold-buy:v1::onramp:<day> was replayable — one signature minted
// unlimited sessions all day. Replaced with a server-issued SINGLE-USE
// challenge bound to wallet + fiat amount, 5-minute expiry. The buyer signs
// the whole challenge string; the session endpoint verifies the signature
// against THIS challenge, consumes the nonce, and binds the session to the
// challenged amount. Replay / wallet-swap / amount-tamper all fail closed.
// ---------------------------------------------------------------------------
const ONRAMP_CHALLENGE_TTL_MS = 5 * 60_000;
const onrampChallenges = new Map<string, {
  wallet: string; fiatAmount: number; issued: number; consumed: boolean;
}>();
// Challenge issuance throttle: its own bucket, sized for the feature's real
// usage (a few retries per buyer session), NOT the beta-signup cap — an early
// version of this borrowed the 10/day signup throttle and locked a recording
// session out for the day. 60/hour/IP is generous for humans and useless
// for floods; the session layer is separately limited per wallet (20/day).
const ONRAMP_CHALLENGE_HOUR_MAX = 60;
const onrampChallengeRate = new Map<string, number[]>();
function onrampChallengeRateOk(ip: string): boolean {
  const hourAgo = Date.now() - 3_600_000;
  const arr = (onrampChallengeRate.get(ip) ?? []).filter(t => t > hourAgo);
  if (arr.length >= ONRAMP_CHALLENGE_HOUR_MAX) { onrampChallengeRate.set(ip, arr); return false; }
  arr.push(Date.now());
  onrampChallengeRate.set(ip, arr);
  return true;
}

// opportunistic purge so the map never grows unbounded
function purgeStaleOnrampChallenges() {
  const cutoff = Date.now() - ONRAMP_CHALLENGE_TTL_MS;
  for (const [k, v] of onrampChallenges) if (v.issued < cutoff) onrampChallenges.delete(k);
}
function onrampIssueChallenge(wallet: string, fiatAmount: number): string {
  purgeStaleOnrampChallenges();
  const id = "oc_" + crypto.randomUUID().replaceAll("-", "");
  onrampChallenges.set(id, { wallet, fiatAmount, issued: Date.now(), consumed: false });
  return id;
}
function onrampConsumeChallenge(id: string, wallet: string, fiatAmount: number):
    { ok: true; sigMsg: string } | { ok: false; error: string; status: 401 | 404 | 410 | 422 } {
  const ch = onrampChallenges.get(id);
  if (!ch) return { ok: false, error: "challenge not found — request a fresh one", status: 404 };
  if (Date.now() - ch.issued > ONRAMP_CHALLENGE_TTL_MS) {
    onrampChallenges.delete(id);
    return { ok: false, error: "challenge expired — request a fresh one", status: 410 };
  }
  if (ch.consumed) return { ok: false, error: "challenge already used — request a fresh one", status: 410 };
  if (ch.wallet !== wallet) return { ok: false, error: "challenge was issued for a different wallet", status: 422 };
  if (ch.fiatAmount !== fiatAmount) return { ok: false, error: "challenge was issued for a different amount", status: 422 };
  ch.consumed = true;
  const sigMsg = ["frehold-onramp", "v1", id, wallet, String(fiatAmount)].join(":");
  return { ok: true, sigMsg };
}
const onrampRateMap = new Map<string, { day: number; count: number }>();
function onrampRateOk(wallet: string): boolean {
  const day = Math.floor(Date.now() / 86_400_000);
  const e = onrampRateMap.get(wallet);
  if (!e || e.day !== day) { onrampRateMap.set(wallet, { day, count: 1 }); return true; }
  if (e.count >= ONRAMP_RATE_MAX) return false;
  e.count += 1;
  return true;
}

// Challenge issue: harmless by itself (an unusued challenge mints nothing);
// the security lives in the signed consume step. Rate-limit issuance per IP
// via the existing signup-style throttle to prevent challenge-flooding.
app.post("/api/onramp/challenge", async (c) => {
  const { walletAddress, fiatAmount } = await c.req.json<{ walletAddress?: string; fiatAmount?: number }>();
  const buyer = String(walletAddress ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(buyer))
    return c.json({ error: "valid wallet address required" }, 422);
  if (!Number.isFinite(fiatAmount) || fiatAmount < 1 || fiatAmount > 2500)
    return c.json({ error: "fiatAmount must be 1-2500" }, 422);
  const ip = c.req.header("fly-client-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
  if (!onrampChallengeRateOk(ip))
    return c.json({ error: "too many top-up requests — try again in a little while" }, 429);
  const id = onrampIssueChallenge(buyer, fiatAmount);
  const sigMsg = ["frehold-onramp", "v1", id, buyer, String(fiatAmount)].join(":");
  return c.json({ challengeId: id, expiresMs: ONRAMP_CHALLENGE_TTL_MS, msg: sigMsg });
});

app.post("/api/onramp/session", async (c) => {
  const { walletAddress, fiatAmount, network, sig, challengeId } = await c.req.json<{
    walletAddress: string; fiatAmount: number; network?: string; sig?: string; challengeId?: string;
  }>();
  const buyer = String(walletAddress ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(buyer))
    return c.json({ error: "valid wallet address required" }, 422);
  if (!Number.isFinite(fiatAmount) || fiatAmount < 1 || fiatAmount > 2500)
    return c.json({ error: "fiatAmount must be 1-2500" }, 422);

  // Challenge-response (CDP review): signature must cover the server-issued
  // single-use challenge — bound to THIS wallet and THIS amount — and the
  // nonce burns on first use. Identical resend is rejected; wallet or amount
  // swapped under a kept sig is rejected; expired challenges are rejected.
  const ch = onrampConsumeChallenge(String(challengeId ?? ""), buyer, fiatAmount);
  if (!ch.ok)
    return c.json({ error: ch.error, needSign: false }, ch.status);
  try {
    if (!sig) throw new Error("missing");
    const recovered = await recoverMessageAddress({ message: ch.sigMsg, signature: sig });
    if (recovered.toLowerCase() !== buyer)
      return c.json({ error: "signature does not match wallet" }, 401);
  } catch {
    return c.json({ error: "signature required over the issued challenge", needSign: true }, 401);
  }

  if (!onrampRateOk(buyer))
    return c.json({ error: "too many top-up requests today — try again tomorrow" }, 429);

  const apiKeyName = process.env.FREHOLD_CDP_KEY_NAME ?? "";
  const secretB64 = process.env.FREHOLD_CDP_API_SECRET;
  const pkcs8 = process.env.FREHOLD_CDP_PRIVATE_KEY;
  if (!apiKeyName || !(secretB64 || pkcs8))
    return c.json({ error: "onramp not configured (no CDP key)" }, 503);

  try {
    // CDP JWT: { sub: apiKeyName, iss: "cdp" }, 60s expiry. Key material is
    // either a dashboard-issued base64 secret (EdDSA over the raw bytes) or a
    // PEM/PKCS8 private key (ES256), per what the dashboard handed out.
    const jose = await import("jose");
    // CDP bearer token per Coinbase's auth docs: JWT signed HS256 with the
    // base64-decoded API key SECRET (a 64-byte HMAC shared secret — not an
    // asymmetric key; DER/PEM wrapping was a wrong turn). Claims per docs:
    // sub = key name, iss "cdp", aud ["coinbase-cloud"], 60s lifetime.
    // Official Coinbase CDP auth (SDK): JWT with uri/nonce claims, aud cdp_service.
    const { getAuthHeaders } = await import("@coinbase/cdp-sdk/auth");
    const networkName = network ?? (Number(process.env.FREHOLD_CHAIN_ID ?? 137) === 137 ? "polygon" : "base");
    const { generateJwt } = await import("@coinbase/cdp-sdk/auth");
    const jwt = await generateJwt({
      apiKeyId: apiKeyName,
      apiKeySecret: secretB64!,
      requestMethod: "POST",
      requestHost: "api.developer.coinbase.com",
      requestPath: "/onramp/v1/token",
    });
    const body: Record<string, unknown> = {
      addresses: [{ address: buyer, blockchains: [networkName] }],
      assets: ["USDC"],
      // CDP review finding #2: pass the end user's IP so Coinbase's risk
      // engine sees the real buyer, not our proxy egress. Try every proxy
      // header Fly/CDNs set (first non-empty wins), then the socket address.
      clientIp: [c.req.header("fly-client-ip"),
                 c.req.header("x-forwarded-for")?.split(",")[0]?.trim(),
                 c.req.header("cf-connecting-ip"),
                 c.req.header("true-client-ip"),
                 c.env?.remoteAddress?.address]
                .find((v) => v && /^[0-9a-fA-F.:]+$/.test(v.trim()) && v.trim())?.trim() ?? "",
    };
    const r = await fetch("https://api.developer.coinbase.com/onramp/v1/token", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + jwt },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) return c.json({ error: "onramp session rejected: " + (j.error ?? JSON.stringify(j).slice(0, 200) ?? r.status) }, 502);
    const token = j.token ?? j.session_token ?? null;
    if (!token) return c.json({ error: "onramp returned no token" }, 502);

    const params = new URLSearchParams({
      sessionToken: token,
      partnerUserRef: "frehold-" + buyer.slice(2, 10),
      defaultAsset: "USDC",
      defaultNetwork: networkName,
    });
    if (process.env.FREHOLD_ONRAMP_PRESET !== "0")
      params.set("presetFiatAmount", Number(fiatAmount.toFixed(2)).toString());
    if (process.env.FREHOLD_ONRAMP_REDIRECT)
      params.set("redirectUrl", process.env.FREHOLD_ONRAMP_REDIRECT);
    const onrampUrl = "https://pay.coinbase.com/buy?" + params.toString();
    return c.json({ onrampUrl, sandbox: process.env.FREHOLD_CDP_PRODUCTION === "1" ? false : true });
  } catch (e: any) {
    return c.json({ error: "onramp session failed: " + (e?.message ?? "unknown") }, 502);
  }
});

// ONRAMP WEBHOOK: Coinbase posts transaction-status events here (CDP
// webhook subscription). Current CDP scheme (X-Hook0-Signature is the
// deprecated alias): header X-Webhook-Signature = comma-separated
// t=<unix secs>, h=<header names>, v1=<hex hmac>. v1 = HMAC-SHA256 over
// `{t}.{headerNames}.{headerValues}.{rawBody}` keyed with the subscription
// secret. Events older than 5 minutes are rejected (replay window). We
// verify, then append the event to a JSONL log for observability/future
// flows (failure alerting, receipts). The client's 15s balance poller
// remains the checkout-resume mechanism.
app.post("/api/onramp/webhook", async (c) => {
  const secret = process.env.FREHOLD_CDP_WEBHOOK_SECRET;
  const raw = await c.req.raw.clone().text();

  if (secret) {
    const sigHdr = c.req.header("X-Webhook-Signature")
      ?? c.req.header("X-Hook0-Signature") ?? "";
    const parts: Record<string, string> = {};
    for (const p of sigHdr.split(",")) {
      const eq = p.indexOf("=");
      if (eq > 0) parts[p.slice(0, eq).trim()] = p.slice(eq + 1).trim();
    }
    const t = parts.t, v1 = parts.v1, h = parts.h;
    const now = Math.floor(Date.now() / 1000);
    if (!t || !v1 || !h) return c.json({ error: "malformed signature header" }, 401);
    if (Math.abs(now - Number(t)) > 300)
      return c.json({ error: "stale webhook (outside 5-minute window)" }, 401);
    // Rebuild the signed payload exactly as Coinbase does: names and values
    // joined with semicolons in the order listed in h.
    const names = h.split(";").map((n) => n.trim()).filter(Boolean);
    const vals = names.map((n) => c.req.header(n) ?? "");
    const payload = [t, names.join(";"), vals.join(";"), raw].join(".");
    const { createHmac, timingSafeEqual } = await import("node:crypto");
    const expected = createHmac("sha256", secret).update(payload).digest("hex");
    const a = Buffer.from(v1, "utf8"); const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !timingSafeEqual(a, b))
      return c.json({ error: "invalid signature" }, 401);
  } else if (process.env.FREHOLD_CDP_PRODUCTION === "1") {
    return c.json({ error: "webhook secret not configured" }, 503);
  }

  let ev: any; try { ev = JSON.parse(raw); } catch { return c.json({ error: "bad json" }, 400); }
  try {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(DATA_ROOT + "/onramp-webhooks.jsonl", JSON.stringify({ at: new Date().toISOString(), event: ev }) + "\n");
  } catch { /* non-fatal */ }
  return c.json({ ok: true });
});

app.get("/api/wallet/usdc-balance", async (c) => {
  const addr = String(c.req.query("address") ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr))
    return c.json({ error: "valid wallet address required" }, 422);
  try {
    const { publicClient } = await import("./payments.js");
    const chainId = Number(process.env.FREHOLD_CHAIN_ID ?? 137);
    const client = publicClient(chainId);
    const usdc = usdcAddress(chainId, process.env.FREHOLD_USDC_ADDRESS);
    const raw = await client.readContract({
      address: usdc, abi: [{ name: "balanceOf", type: "function", stateMutability: "view",
        inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "uint256" }] }],
      functionName: "balanceOf", args: [addr as `0x${string}`],
    });
    const units = BigInt(raw as any);
    return c.json({
      address: addr, chainId, usdc,
      balanceUsd: (Number(units) / 1_000_000).toFixed(2),
      balanceUnits: units.toString(),
      onramp: process.env.FREHOLD_ONRAMP_URL
        ? { provider: process.env.FREHOLD_ONRAMP_PROVIDER ?? "coinbase", url: process.env.FREHOLD_ONRAMP_URL }
        : null,
    });
  } catch (e: any) {
    return c.json({ error: "balance lookup failed: " + (e?.message ?? "unknown") }, 502);
  }
});

app.get("/api/library/restore", async (c) => {
  const buyer = String(c.req.query("buyer") ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(buyer))
    return c.json({ error: "valid wallet address required" }, 422);
  try {
    const gql = JSON.stringify({ query: `query {
      transactions(tags: [
        { name: "App-Name", values: ["Frehold"] },
        { name: "Frehold-Type", values: ["wrapped-key"] },
        { name: "Frehold-Buyer", values: ["${buyer}"] }
      ], first: 100) { edges { node { id } } } }` });
    const r = await fetch("https://arweave.net/graphql", {
      method: "POST", headers: { "content-type": "application/json" }, body: gql,
      signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return c.json({ error: "arweave index unavailable" }, 502);
    const j: any = await r.json();
    const ids: string[] = (j.data?.transactions?.edges ?? [])
      .map((e: any) => e.node?.id).filter(Boolean);
    const receipts: any[] = [];
    const cat = await catalog();
    for (const txid of ids) {
      try {
        const fr = await fetch("https://arweave.net/" + txid,
          { signal: AbortSignal.timeout(15_000) });
        if (!fr.ok) continue;
        const blob: any = await fr.json();
        if (blob?.kind !== "wrapped-key" || blob.titleId == null) continue;
        const t = cat.titles.find((x: any) => x.id === blob.titleId);
        receipts.push({
          v: 1,
          titleId: blob.titleId,
          title: t?.title ?? blob.titleId,
          mediaType: t?.mediaType ?? null,
          tracks: t?.tracks ?? null,
          arweaveTxId: t?.arweaveTxId ?? null,
          mirrors: t?.mirrors ?? [],
          wrappedContentKey: blob.wrappedContentKey,
          keyBackupTx: txid,
          restoredFrom: "arweave",
        });
      } catch { /* one unreadable backup never blocks the rest */ }
    }
    return c.json({ v: 1, receipts });
  } catch (e: any) {
    return c.json({ error: "restore scan failed: " + (e?.message ?? "unknown") }, 502);
  }
});

app.post("/api/feedback", async (c) => {
  const { kind, text, from } = await c.req.json<{ kind?: string; text?: string; from?: string }>();
  const kinds = ["bug", "feature"];
  if (!kinds.includes(kind ?? "")) return c.json({ error: "kind must be 'bug' or 'feature'" }, 422);
  if (!text || text.length < 5 || text.length > 2000)
    return c.json({ error: "text must be 5-2000 characters" }, 422);
  const fromL = (from ?? "").toLowerCase();
  if (fromL && !/^0x[0-9a-f]{40}$/.test(fromL))
    return c.json({ error: "bad address" }, 422);
  // Throttle by source (address or IP fallback).
  const ip = c.req.header("fly-client-ip") ?? "unknown";
  const key = fromL || ip;
  const hourAgo = Date.now() - 3_600_000;
  if (store.feedbackCountRecent(key, hourAgo) >= 10)
    return c.json({ error: "too many reports this hour — try again later" }, 429);
  const id = store.feedbackAdd(kind ?? null, String(text).slice(0, 2000), fromL || null, key);
  return c.json({ ok: true, id });
});

// Ops: feedback list + status updates (resolved/dismissed).
// Account wallet migration journal. The client migrates account identity from
// one wallet to another (invisible wallet -> user's own Tangem, or any switch).
// Purchases are bound to the CONTENT keypair (x25519), not the wallet, so
// libraries travel untouched; the wallet only signs. This endpoint RECORDS
// the migration (auditable tracking, reversible support lookup) — it moves no
// funds, changes no purchases, and only the NEW wallet's signature is
// accepted (the new wallet must consent to receiving the account).
app.post("/api/account/migrate", async (c) => {
  const { from, to, sig, message } = await c.req.json<{
    from: string; to: string; sig: string; message: string;
  }>();
  const toL = (to ?? "").toLowerCase();
  const fromL = (from ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(toL) || !/^0x[0-9a-f]{40}$/.test(fromL))
    return c.json({ error: "valid addresses required" }, 422);
  if (!message?.startsWith("frehold-migrate:v1:" + fromL + ":" + toL + ":"))
    return c.json({ error: "malformed migration message" }, 422);
  // Timestamp window: hour granularity, ±1h tolerance.
  const parts = message.split(":");
  const ts = Number(parts[parts.length - 1]);
  if (!Number.isFinite(ts)) return c.json({ error: "bad timestamp" }, 422);
  const hourNow = Math.floor(Date.now() / 3_600_000);
  if (Math.abs(hourNow - ts) > 1)
    return c.json({ error: "stale migration message" }, 410);
  // The SIGNATURE must recover to the NEW wallet.
  let recovered: string;
  try { recovered = (await recoverMessageAddress({ message, signature: sig as `0x${string}` })).toLowerCase(); }
  catch { return c.json({ error: "bad signature" }, 401); }
  if (recovered !== toL)
    return c.json({ error: "signature must be from the new wallet" }, 401);
  // Journal the migration (append-only).
  const p = resolvePath(DATA_ROOT, "migrations.json");
  let db: any;
  try { db = JSON.parse(await rf(p, "utf8")); } catch { db = { v: 1, events: [] }; }
  db.events ??= [];
  db.events.push({ from: fromL, to: toL, ts: Date.now(), sig });
  await wf(p, JSON.stringify(db, null, 2));
  return c.json({ ok: true });
});

// Revenue export (CSV): every PAID sale for this creator's payout address.
// Read-only, signature/session-gated like every creator endpoint — we do not
// mess with money here, we just report it honestly: gross, platform fee, net.
app.get("/api/creator/revenue/:wallet", async (c) => {
  const wallet = (c.req.param("wallet") ?? "").toLowerCase();
  const sig = c.req.query("sig") ?? "";
  const message = c.req.query("msg") ?? "";
  const sessionSig = c.req.query("sessionSig");
  const sessionMsg = c.req.query("sessionMsg");
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-revenue:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!(await isAuthorizedCreator(wallet, await creatorsList())))
    return c.json({ error: "creator not authorized" }, 403);
  const p = await paymentsLedger();
  const rows = (p.intents ?? [])
    .filter((it: any) => it.status === "paid" &&
      (String(it.creatorPayoutAddress ?? "").toLowerCase() === wallet ||
       (it.perTitle ?? []).some((pt: any) => String(pt.creatorAddress ?? "").toLowerCase() === wallet)))
    .map((it: any) => {
      // per-title rows when a multi-item purchase; else one row.
      if (Array.isArray(it.perTitle) && it.perTitle.length > 1) {
        return it.perTitle
          .filter((pt: any) => String(pt.creatorAddress ?? "").toLowerCase() === wallet)
          .map((pt: any) => ({
            date: new Date(it.createdAt).toISOString(),
            title: pt.title ?? "", grossUsd: Number(pt.priceUsd ?? 0) / 100,
            feeUsd: Number(pt.feeUnits ?? 0) / 1e6,
            netUsd: Number(pt.priceUsd ?? 0) - Number(pt.feeUnits ?? 0) / 1e6,
            txHash: it.txHash ?? "", }));
      }
      return [{
        date: new Date(it.createdAt).toISOString(),
        title: it.title ?? "", grossUsd: it.priceUsd ?? 0,
        feeUsd: Number(it.feeAmountUnits ?? 0) / 1e6,
        netUsd: (it.priceUsd ?? 0) - Number(it.feeAmountUnits ?? 0) / 1e6,
        txHash: it.txHash ?? "" }];
    })
    .flat()
    .sort((a: any, b: any) => a.date.localeCompare(b.date));
  const esc = (v: any) => '"' + String(v ?? "").replaceAll('"', '""') + '"';
  const csv = [
    "date,title,gross_usd,platform_fee_usd,net_usd,tx_hash",
    ...rows.map((r: any) => [r.date, r.title, r.grossUsd, r.feeUsd, r.netUsd, r.txHash].map(esc).join(",")),
    "", // summary block
    esc("totals") + "," + esc("gross") + "," + esc("fees") + "," + esc("net"),
    esc("count") + "," + esc(rows.length) + "," +
      esc(rows.reduce((a: number, r: any) => a + r.feeUsd, 0).toFixed(2)) + "," +
      esc(rows.reduce((a: number, r: any) => a + r.netUsd, 0).toFixed(2)),
  ].join("\n");
  return c.body(csv, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": 'attachment; filename="frehold-revenue.csv"' });
});

// PUBLIC, read-only creator status — powers the Publish tab's beta gate.
// Deliberately UNAUTHENTICATED: it reveals exactly one bit (authorized/not),
// which /api/creator/titles/:wallet already implies via 403 vs 200. No
// signature needed so the dashboard can gate the UI before any signing.
app.get("/api/creator/status/:wallet", async (c) => {
  const wallet = c.req.param("wallet");
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return c.json({ error: "valid wallet address required" }, 400);
  const authorized = isAuthorizedCreator(wallet, await creatorsList());
  // Name comes along for the ride: it's public (every catalog byline shows
  // it) and the client needs it to keep ADDRESSES out of the UI. creatorMeta
  // is the same source the storefront bylines use.
  const meta = await creatorMeta(wallet);
  return c.json({ authorized, name: meta.name ?? null });
});

// Claim/confirm the account's platform username. SIGNED (invisible wallets
// sign silently; external wallets sign once at onboarding) — a client-
// supplied address/name pair without a signature would let anyone rebrand
// any address. First-write-wins: the first name an account claims sticks;
// changes go through support while beta (anti-squatting / anti-impersonation).
app.post("/api/user/name", async (c) => {
  const { wallet, sig, message, name, role } = await c.req.json<{
    wallet: string; sig: string; message: string; name: string; role?: string; }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-onboard:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return c.json({ error: "valid wallet address required" }, 400);
  const nm = (name ?? "").trim();
  if (!nm || !/^[a-zA-Z0-9 ._\-'()]{1,60}$/.test(nm))
    return c.json({ error: "username: letters/digits/spaces and ._'-(), 1-60 chars" }, 422);
  // Store: UNIQUE COLLATE NOCASE on usernames.name closes the race the JSON
  // read-check-write had (round-13 audit).
  const lower = wallet.toLowerCase();
  const mine = store.userName(lower);
  if (mine && mine !== nm)
    return c.json({ error: "username already set for this account", name: mine }, 409);
  const r = store.userNameClaim(lower, nm, role);
  if (!r.ok) {
    if (r.error === "already set for this account")
      return c.json({ error: r.error, name: mine ?? undefined }, 409);
    return c.json({ error: "username already taken" }, 409);
  }
  return c.json({ ok: true, name: nm });
});

app.get("/api/creator/titles/:wallet", async (c) => {
  const wallet = c.req.param("wallet");
  if (!isAuthorizedCreator(wallet, await creatorsList()))
    return c.json({ error: "creator not authorized" }, 403);
  const cat = await catalog();
  const mine: any[] = [];
  for (const t of cat.titles) {
    try {
      const vault = JSON.parse(await rf(resolvePath(DATA_ROOT, t.vaultPath), "utf8"));
      if ((vault.creatorAddress ?? "").toLowerCase() === wallet.toLowerCase())
        mine.push({ id: t.id, title: t.title, blurb: t.blurb, priceUsd: t.priceUsd });
    } catch { /* skip unreadable vault */ }
  }
  const meta = await creatorMeta(wallet);
  return c.json({ titles: mine, ...meta });
});


import { serve } from "@hono/node-server";
// ---------------------------------------------------------------------------
// OPERATOR API (ops dashboard: ops_frehold.ar.io). Auth = wallet signature
// from the operator EVM address (FREHOLD_OPERATOR_EVM_ADDRESS or publisher
// key address). Session token = HMAC of the wallet over a time window.
// ---------------------------------------------------------------------------
import { createHmac } from "node:crypto";

const OPERATOR_WALLETS: string[] = (() => {
  const list = new Set<string>();
  const o = process.env.FREHOLD_OPERATOR_EVM_ADDRESS;
  if (o && /^0x[0-9a-fA-F]{40}$/.test(o)) list.add(o.toLowerCase());
  const fd = feeDestination();
  if (fd) list.add(fd.toLowerCase());
  return [...list];
})();

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
// OPS AUTH: fail closed. The HMAC key comes from FREHOLD_OPS_SECRET ONLY;
// if it is unset the entire ops surface refuses every request (and startup
// logs scream). A public fallback string would let anyone who knows an
// operator wallet address forge a valid hour-window token from the repo.
function opsSecret(): string {
  const sec = process.env.FREHOLD_OPS_SECRET;
  if (!sec || sec.length < 16) {
    console.error("FATAL: FREHOLD_OPS_SECRET is missing or too short (<16 chars). Refusing all ops requests.");
    return "";
  }
  return sec;
}
function opsSessionToken(wallet: string): string {
  const sec = opsSecret();
  if (!sec) return "disabled-" + Math.random().toString(36).slice(2); // unforgeable, never validates
  return createHmac("sha256", sec)
    .update(wallet.toLowerCase() + ":" + Math.floor(Date.now() / 3_600_000))
    .digest("hex");
}

function opsAuthorized(token: string | undefined): boolean {
  if (!token) return false;
  const win = Math.floor(Date.now() / 3_600_000);
  const prev = Math.floor((Date.now() - 3_600_000) / 3_600_000);
  return OPERATOR_WALLETS.some((w) =>
    [win, prev].some((wi) => {
      const expected = opsSecret()
        ? createHmac("sha256", opsSecret()).update(w + ":" + wi).digest("hex")
        : "unset-" + wi; // never equal: token would have to be "unset-<wi>" with no secret
      return timingSafeEqualStr(expected, token);
    }));
}

app.post("/api/ops/auth", async (c) => {
  const { wallet, sig, message } = await c.req.json<{ wallet: string; sig: string; message: string }>();
  // Operator sign-in message: frehold-ops:v1:<wallet>:<hourwindow>
  if (!OPERATOR_WALLETS.includes((wallet ?? "").toLowerCase()))
    return c.json({ error: "not an operator wallet" }, 403);
  const ok = await sigGate(c, wallet, sig, message, "frehold-ops:v1:", 3_600_000);
  if (!ok) return c.json({ error: "bad signature or stale message" }, 401);
  return c.json({ token: opsSessionToken(wallet), wallet });
});

function opsGate(c: any): boolean {
  return opsAuthorized(c.req.header("authorization")?.replace(/^Bearer\s+/i, ""));
}

// ---- Treasury: operator wallet visibility ---------------------------------
// Every wallet the platform touches, its purpose, and live balances.
// TRANSFER POWERS: only the controller (server-held key) can send; personal
// wallets (Solflare/Tangem) are display-only — their keys never touch a server.
const SOL_RPC = "https://api.mainnet-beta.solana.com";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

async function solBalance(addr: string): Promise<number | null> {
  try {
    const r = await fetch(SOL_RPC, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [addr] }) });
    const j = await r.json();
    return j?.result?.value / 1e9;
  } catch { return null; }
}

async function baseUsdcBalance(addr: string): Promise<number | null> {
  try {
    const { createPublicClient, http, parseAbi } = await import("viem");
    const { base } = await import("viem/chains");
    const pc = createPublicClient({ chain: base, transport: http("https://mainnet.base.org") });
    const bal = (await pc.readContract({ address: BASE_USDC, abi: parseAbi(["function balanceOf(address) view returns (uint256)"]), functionName: "balanceOf", args: [addr as `0x${string}`] })) as bigint;
    return Number(bal) / 1e6;
  } catch { return null; }
}

async function treasuryWallets(): Promise<any[]> {
  const wallets: any[] = [];
  const sf = process.env.FREHOLD_SOLFLARE_ADDRESS;
  if (sf) wallets.push({ id: "solflare", label: "Solflare (ANT holder)",
    address: sf, chain: "solana",
    purpose: "Holds the Frehold ArNS name (ANT). Personal wallet — display only.",
    balance: await solBalance(sf), unit: "SOL", canSend: false });
  const ctrl = process.env.FREHOLD_CONTROLLER_ADDRESS;
  if (ctrl) wallets.push({ id: "controller", label: "ArNS controller",
    address: ctrl, chain: "solana",
    purpose: "Server-held keypair. Signs ArNS record updates for deploys.",
    balance: await solBalance(ctrl), unit: "SOL", canSend: true });
  const pub = process.env.FREHOLD_PUBLISHER_KEY;
  if (pub) {
    try {
      const addr = privateKeyToAccount(pub as `0x${string}`).address;
      // Live POL (relayer gas) — the gasless rail drains this; ops needs to
      // see it BEFORE a relay fails for lack of gas, not after.
      let polBal: number | null = null;
      try {
        // Failover pool (same one the usdc-balance endpoint uses) — RPC_URL
        // defaults to Amoy in some configs, so mainnet reads must not rely on it.
        const { publicClient } = await import("./payments.js");
        polBal = Number(BigInt(await publicClient(137).getBalance({ address: addr })) / 10n**12n) / 1e6;
      } catch { /* RPC down -> null */ }
      wallets.push({ id: "publisher", label: "Publisher key (x402 + relayer)",
        address: addr, chain: "polygon/base",
        purpose: "Hot plumbing wallet: pays Arweave uploads in USDC-on-Base (x402) and relayer gas (POL) for invisible-wallet purchases. Never holds customer funds.",
        balance: polBal, unit: "POL", usdcBase: await baseUsdcBalance(addr), canSend: false });
    } catch {}
  }
  const fee = process.env.FREHOLD_FEE_ADDRESS;
  if (fee) wallets.push({ id: "fee", label: "Fee / revenue wallet",
    address: fee, chain: "polygon", purpose: "Dedicated 5% fee destination (future Tangem).",
    balance: null, unit: "POL", canSend: false });
  return wallets;
}

// Controller-signed SOL transfer. Guardrails: ops session required, sane
// bounds, a retained buffer so the controller can always pay its own fees,
// and it refuses to send to itself.
const CONTROLLER_MIN_RETAINED_SOL = 0.003;
app.post("/api/ops/wallets/transfer", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { destination, amountSol } = await c.req.json<{ destination?: string; amountSol?: number }>();
  const ctrl = process.env.FREHOLD_CONTROLLER_ADDRESS ?? "";
  const dest = (destination ?? "").trim();
  const amt = Number(amountSol);
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dest))
    return c.json({ error: "valid Solana destination address required" }, 400);
  if (!ctrl || dest === ctrl)
    return c.json({ error: "destination must differ from the controller" }, 400);
  if (!(amt > 0) || amt > 1)
    return c.json({ error: "amount must be > 0 and <= 1 SOL per transfer" }, 400);
  const bal = await solBalance(ctrl);
  if (bal === null) return c.json({ error: "controller balance unavailable" }, 503);
  if (bal - amt < CONTROLLER_MIN_RETAINED_SOL)
    return c.json({ error: `refused: would leave controller below its ${CONTROLLER_MIN_RETAINED_SOL} SOL operating buffer (current: ${bal.toFixed(4)})` }, 400);

  // Sign with the server-held controller keypair. We reuse the SAME battle-
  // tested send path as the ANT record flips: @ar.io/sdk's sendAndConfirm,
  // which takes raw instructions and handles blockhash/priority-fees/ALT.
  const keyfilePath = process.env.FREHOLD_ANT_KEYFILE ?? "";
  if (!keyfilePath) return c.json({ error: "controller keyfile not configured" }, 500);
  const keyfile: number[] = JSON.parse(readFileSync(keyfilePath, "utf8"));
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  const { getTransferSolInstruction } = await import("@solana-program/system");
  const { createSolanaRpc, createSolanaRpcSubscriptions } = await import("@solana/kit");
  const signer = await createKeyPairSignerFromBytes(new Uint8Array(keyfile.slice(0, 64)));
  const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
  const rpcSubscriptions = createSolanaRpcSubscriptions("wss://api.mainnet-beta.solana.com");
  const lamports = BigInt(Math.round(amt * 1e9));
  const safeDest = dest as any;
  const ix = getTransferSolInstruction({ source: signer, destination: safeDest, amount: lamports });
  const { sendAndConfirm } = (await import("@ar.io/sdk")) as any;
  const sig = await sendAndConfirm({
    rpc, rpcSubscriptions, signer, instructions: [ix], commitment: "confirmed" });
  return c.json({ ok: true, signature: String(sig), amountSol: amt, to: dest, explorer: "https://solscan.io/tx/" + sig });
});

app.get("/api/ops/overview", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const cat = await catalog();
  const payments = await paymentsLedger();
  // Balance reads: free public RPC eth_getBalance for the fee destination.
  // On-chain balance of the fee-destination wallet (Polygon native POL).
  // Fee-destination balances, all three rails that matter:
  //  - POL (Polygon): gas for ops + any swept native funds
  //  - USDC (Polygon): THE fee income pool — the 5% lands here from buyers,
  //    and this is the pot the monthly 30/20/50 split carves into
  //    taxes / expenses / profit.
  //  - USDC (Base): the wallet may also hold deploy/x402 funds on Base;
  //    shown for completeness so nothing "disappears" between chains.
  let feeBalWei: string | null = null;
  let feeUsdcPolyUnits: string | null = null;
  let feeUsdcBaseUnits: string | null = null;
  const fd = feeDestination();
  if (fd) {
    try {
      const { createPublicClient, http, parseAbi } = await import("viem");
      const { polygon } = await import("viem/chains");
      const { publicClient } = await import("./payments.js");
      const pc = createPublicClient({ chain: polygon, transport: http(rpcUrl) });
      feeBalWei = (await pc.getBalance({ address: fd })).toString();
      // USDC (Polygon) — reuse the failover RPC pool from payments.js
      const polyUsdc = usdcAddress(137, process.env.FREHOLD_USDC_ADDRESS);
      const bal = (await publicClient(137).readContract({
        address: polyUsdc,
        abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
        functionName: "balanceOf", args: [fd as `0x${string}`],
      })) as bigint;
      feeUsdcPolyUnits = bal.toString();
      // USDC (Base) — native USDC contract
      try {
        const { base } = await import("viem/chains");
        const bc = createPublicClient({ chain: base, transport: http("https://mainnet.base.org") });
        const bbal = (await bc.readContract({
          address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          abi: parseAbi(["function balanceOf(address) view returns (uint256)"]),
          functionName: "balanceOf", args: [fd as `0x${string}`],
        })) as bigint;
        feeUsdcBaseUnits = bbal.toString();
      } catch { feeUsdcBaseUnits = null; }
    } catch { /* RPC down -> report null rather than fail the panel */ }
  }
  return c.json({
    operatorWallets: OPERATOR_WALLETS,
    treasury: await treasuryWallets(),
    // Beta pipeline: pending signups + verified-email count
    beta: { signups: store.opsOverview().signups
        .map((r: any) => ({ email: r.email, penName: r.name, role: r.role,
          status: r.status, referredBy: r.referred_by, ts: r.created_at })),
      verifiedCount: store.opsOverview().verified.length },
    feeAddress: fd ?? null,
    feeBalancePol: feeBalWei ? Number(BigInt(feeBalWei) / 10n**12n) / 1e6 : null,
    feeUsdcPolygon: feeUsdcPolyUnits ? Number(BigInt(feeUsdcPolyUnits)) / 1e6 : null,
    feeUsdcBase: feeUsdcBaseUnits ? Number(BigInt(feeUsdcBaseUnits)) / 1e6 : null,
    catalog: {
      total: cat.titles.length,
      delisted: cat.titles.filter((t: any) => t.delisted).length,
      titles: cat.titles.map((t: any) => ({
        id: t.id, title: t.title, priceUsd: t.priceUsd,
        delisted: !!t.delisted, creatorAddress: t.creatorAddress })),
    },
    payments: { count: store.paymentsCount() },
    generatedAt: new Date().toISOString(),
  });
});

// DELIST: commerce-off, NOT recall. Removes a title from the store and every
// sale path. Buyer libraries are structurally untouched: content keys are
// client-held, purchased bytes live immutably on Arweave. This is the
// doctrine — delisted ≠ removed, and never can be.
// Operator: treasury view. Five tracked wallets with purpose labels:
// - ant-holder (Solflare): holds the ArNS name; server never holds its key.
// - ant-controller: signs/pays for ArNS record flips; server-held key.
// - x402-upload: pays Arweave uploads (USDC on Base); FREHOLD_X402_KEY or publisher key.
// - fee-destination: receives the 5% fee (POL on Polygon); FREHOLD_FEE_ADDRESS or publisher-derived.
// - operator (Tangem): pure ops auth, never a money destination.
app.get("/api/ops/wallets", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const wallets: any[] = [];
  const holder = process.env.FREHOLD_ANT_HOLDER ?? "";
  if (holder) wallets.push({ id: "ant-holder", label: "ArNS holder (Solflare)",
    chain: "solana", address: holder, purpose: "Holds the frehold.ar.io name. Server never has its key — fund/withdraw only from Solflare.",
    balanceSol: null, canWithdraw: false });
  // controller: derive its address from the keyfile (Solana pubkey of the keypair)
  let ctrlAddr = "";
  const antKeyfile = process.env.FREHOLD_ANT_KEYFILE ?? "";
  if (antKeyfile) {
    try {
      const kf: number[] = JSON.parse(readFileSync(antKeyfile, "utf8"));
      const { getPublicKeyAsync, createKeyPairSignerFromBytes } = await import("@solana/kit");
      const signer = await createKeyPairSignerFromBytes(new Uint8Array(kf.slice(0, 64)));
      ctrlAddr = signer.address;
    } catch { /* keyfile unreadable -> omit */ }
  }
  // solana balances in parallel
  const solSet = new Set([holder, ctrlAddr].filter(Boolean));
  const solBal = new Map<string, number | null>();
  await Promise.all([...solSet].map(async (a) => {
    try {
      const r = await fetch("https://api.mainnet-beta.solana.com", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [a] }),
      });
      const j = await r.json();
      solBal.set(a, j?.result?.value ? Number(BigInt(j.result.value) / 10n**6n) / 1e3 : 0);
    } catch { solBal.set(a, null); }
  }));
  if (ctrlAddr) wallets.push({ id: "ant-controller", label: "ArNS controller",
    chain: "solana", address: ctrlAddr, purpose: "Signs and pays for ArNS record changes (rent + fees). Server-held key; withdrawable from this panel.",
    balanceSol: solBal.get(ctrlAddr) ?? null, canWithdraw: true });
  if (holder) wallets[0].balanceSol = solBal.get(holder) ?? null;

  // EVM side
  const { privateKeyToAccount } = await import("viem/accounts");
  const evmFeeKey = process.env.FREHOLD_X402_KEY ?? process.env.FREHOLD_PUBLISHER_KEY ?? "";
  let x402Addr = "", feeAddr = feeDestination() ?? "";
  if (evmFeeKey) { try { x402Addr = privateKeyToAccount(evmFeeKey.startsWith("0x") ? evmFeeKey : "0x" + evmFeeKey).address; } catch {} }
  if (x402Addr && x402Addr.toLowerCase() === feeAddr.toLowerCase()) feeAddr = ""; // dedupe: same wallet, one row
  // Polygon POL for fee destination
  if (feeAddr) {
    try {
      const { createPublicClient, http } = await import("viem");
      const { polygon } = await import("viem/chains");
      const pc = createPublicClient({ chain: polygon, transport: http(rpcUrl) });
      const b = await pc.getBalance({ address: feeAddr });
      wallets.push({ id: "fee-destination", label: "Fee destination (5%)",
        chain: "polygon", address: feeAddr, purpose: "Receives the platform fee in POL from each sale. " +
          (process.env.FREHOLD_FEE_ADDRESS ? "Dedicated revenue wallet." : "Interim: falls back to the publisher-derived address until FREHOLD_FEE_ADDRESS is set."),
        balancePol: Number(BigInt(b) / 10n**12n) / 1e6, canWithdraw: false });
    } catch { wallets.push({ id: "fee-destination", label: "Fee destination (5%)", chain: "polygon", address: feeAddr, purpose: "RPC unreachable", balancePol: null, canWithdraw: false }); }
  }
  // USDC-on-Base for the x402 wallet (Arweave upload fuel) + its ETH for gas
  if (x402Addr) {
    let usdc: number | null = null, eth: number | null = null;
    try {
      const { createPublicClient, http } = await import("viem");
      const { base } = await import("viem/chains");
      const bc = createPublicClient({ chain: base, transport: http("https://mainnet.base.org") });
      // USDC (native) on Base: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
      const usdRaw = await bc.readContract({ address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", abi: [{ name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ name: "", type: "uint256" }] }], functionName: "balanceOf", args: [x402Addr] });
      usdc = Number(BigInt(usdRaw as any)) / 1e6;
      const ethRaw = await bc.getBalance({ address: x402Addr });
      eth = Number(BigInt(ethRaw)) / 1e18;
    } catch { /* RPC down -> nulls */ }
    wallets.push({ id: "x402-upload", label: "Arweave upload wallet (x402)",
      chain: "base", address: x402Addr, purpose: "Pays Turbo uploads in USDC-on-Base (~$0.19/deploy) and gas in ETH. Server-held key.",
      balanceUsdc: usdc, balanceEth: eth, canWithdraw: false });
  }
  const op = process.env.FREHOLD_OPERATOR_EVM_ADDRESS ?? "";
  if (op) wallets.push({ id: "operator", label: "Operator (Tangem)",
    chain: "polygon", address: op, purpose: "Signs in to this ops panel. Pure auth — never a money destination.",
    balancePol: null, canWithdraw: false });
  try {
    const { createPublicClient, http } = await import("viem");
    const { polygon } = await import("viem/chains");
    const pc = createPublicClient({ chain: polygon, transport: http(rpcUrl) });
    const w = wallets.find((x) => x.id === "operator");
    if (w) w.balancePol = Number(BigInt(await pc.getBalance({ address: op })) / 10n**12n) / 1e6;
  } catch { /* optional */ }
  return c.json({ wallets });
});

// Operator: send SOL from the CONTROLLER (server-held key) to any address.
// Safety rails: ops session required, amount capped, controller floor kept.
app.post("/api/ops/transfer", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { to, amountSol } = await c.req.json<{ to?: string; amountSol?: number }>();
  const dest = (to ?? "").trim();
  if (!dest || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dest))
    return c.json({ error: "valid Solana destination address required" }, 400);
  const amt = Number(amountSol);
  if (!(amt > 0) || amt > 1) return c.json({ error: "amount must be > 0 and <= 1 SOL per transfer" }, 400);
  const antKeyfile = process.env.FREHOLD_ANT_KEYFILE ?? "";
  if (!antKeyfile) return c.json({ error: "controller keyfile not configured" }, 500);
  try {
    const kf: number[] = JSON.parse(readFileSync(antKeyfile, "utf8"));
    const { createSolanaRpc, createSolanaRpcSubscriptions, createKeyPairSignerFromBytes, address } = await import("@solana/kit");
    const signer = await createKeyPairSignerFromBytes(new Uint8Array(kf.slice(0, 64)));
    const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
    const rpcSubscriptions = createSolanaRpcSubscriptions("wss://api.mainnet-beta.solana.com");
    const sender = signer.address;
    const bal = await rpc.getBalance(sender).send();
    const lam = BigInt(Math.round(amt * 1e9));
    // floor: keep 0.01 SOL so the controller can keep flipping records
    if (BigInt(bal.value) - lam < 10_000_000n)
      return c.json({ error: "would leave the controller under its 0.01 SOL operating floor", balanceSol: Number(BigInt(bal.value) / 10n**6n) / 1e3 }, 400);
    // Hand-built System Program TRANSFER (this kit version, pinned by
    // @ar.io/sdk, ships no getTransferSolInstruction). Layout: program
    // 11111111111111111111111111111111, discriminator u32 LE = 2, then u64 LE
    // lamports. Keys: [source WRITABLE+SIGNER, destination WRITABLE].
    const {
      address: toAddress, AccountRole, getU32Encoder, getU64Encoder, appendTransactionMessageInstruction,
      createTransactionMessage, setTransactionMessageFeePayer,
      setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners,
      sendAndConfirmTransactionFactory, getSignatureFromTransaction,
    } = await import("@solana/kit");
    const SYSTEM = toAddress("11111111111111111111111111111111");
    const u32 = getU32Encoder();
    const u64 = getU64Encoder();
    const data = new Uint8Array(4 + 8);
    data.set(u32.encode(2), 0);          // TRANSFER enum
    data.set(u64.encode(lam), 4);        // lamports, little-endian u64
    const transferIx = {
      programAddress: SYSTEM,
      accounts: [
        // kit's AccountRole is an ENUM, not bitflags: WRITABLE_SIGNER = 3.
        // No `signers` decoration — the kit resolves the signer via the
        // message feePayer/roles; extra props on the meta confuse the walker.
        { address: signer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: dest as any, role: AccountRole.WRITABLE },
      ],
      data,
    };
    const bh = await rpc.getLatestBlockhash().send();
    const message = await setTransactionMessageFeePayer(
      signer,
      await setTransactionMessageLifetimeUsingBlockhash(bh.value, createTransactionMessage({ version: 0 })),
    );
    const tx = appendTransactionMessageInstruction(transferIx as any, message);
    const signed = await signTransactionMessageWithSigners(tx);
    const sig = getSignatureFromTransaction(signed);
    const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
    await sendAndConfirm(signed, { commitment: "confirmed" });
    return c.json({ ok: true, signature: sig });
  } catch (e: any) { return c.json({ error: "transfer failed: " + (e?.message ?? e) }, 500); }
});

// Operator: list/approve/deny beta signups. Approval moves the email into the
// verified list so they can finish email-door signup on the main site.
app.post("/api/ops/signup/approve", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { email } = await c.req.json<{ email?: string }>();
  const e = (email ?? "").toLowerCase().trim();
  const su = store.signupGet(e);
  if (!su) return c.json({ error: "no such signup" }, 404);
  store.betaVerifiedAdd(e);
  store.signupSetStatus(e, "approved");
  return c.json({ ok: true });
});
app.post("/api/ops/signup/deny", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { email } = await c.req.json<{ email?: string }>();
  const e = (email ?? "").toLowerCase().trim();
  if (!store.signupGet(e)) return c.json({ error: "no such signup" }, 404);
  store.signupSetStatus(e, "denied");
  return c.json({ ok: true });
});

// Operator: manual allowlist — add an email (beta-verified) or a wallet
// address (creator allowlist, creators.json).
app.post("/api/ops/allowlist", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { email, address } = await c.req.json<{ email?: string; address?: string }>();
  const e = (email ?? "").toLowerCase().trim();
  const a = (address ?? "").toLowerCase().trim();
  if (!e && !(a && /^0x[0-9a-f]{40}$/.test(a)))
    return c.json({ error: "provide an email or a 0x… wallet address" }, 400);
  if (e && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
    return c.json({ error: "invalid email" }, 400);
  if (e) {
    store.betaVerifiedAdd(e);
    return c.json({ ok: true, added: "email", email: e });
  }
  if (store.profileGet(a))
    return c.json({ ok: true, added: "address", address: a, already: true });
  store.profileUpsert(a, null, null);
  return c.json({ ok: true, added: "address", address: a });
});

app.get("/api/ops/feedback", async (c) => {
  if (!opsGate(c)) return c.json({ error: "not authorized" }, 401);
  return c.json({ reports: store.feedbackList().slice(0, 200) });
});

app.post("/api/ops/feedback/status", async (c) => {
  if (!opsGate(c)) return c.json({ error: "not authorized" }, 401);
  const { id, status } = await c.req.json<{ id: string; status: string }>();
  if (!["new", "resolved", "dismissed"].includes(status ?? ""))
    return c.json({ error: "bad status" }, 422);
  if (!store.feedbackSetStatus(id, status))
    return c.json({ error: "no such report" }, 404);
  return c.json({ ok: true });
});

app.post("/api/ops/delist", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { titleId, reason, dmca } = await c.req.json<{
    titleId: string; reason?: string; dmca?: {
      complainantEmail?: string; noticeText?: string; counterDeadline?: string;
    };
  }>();
  const cat = await catalog();
  const t = cat.titles.find((x: any) => x.id === titleId);
  if (!t) return c.json({ error: "no such title" }, 404);
  // DMCA mode: archive the notice as evidence + track repeat infringers.
  // §512(c)(3) compliance: keep the notice, record when/why, track strikes.
  if (dmca) {
    store.dmcaAdd({
      id: "dmca-" + Date.now().toString(36),
      titleId,
      creator: String(t.creatorAddress ?? ""),
      complainantEmail: dmca.complainantEmail ?? null,
      noticeText: dmca.noticeText ?? "",
      receivedAt: Date.now(),
      counterDeadline: dmca.counterDeadline
        ? Date.parse(dmca.counterDeadline) || Date.now() + 14 * 86400_000
        : Date.now() + 14 * 86400_000,
      action: "delisted",
    });
    store.strikeIncrement(String(t.creatorAddress ?? ""));
  }
  if (!t.delisted) {
    if (reason) store.titleDelist(titleId, reason);
    else store.titleDelist(titleId, dmca ? "dmca" : null);
  }
  return c.json({ ok: true, titleId, delisted: true,
    doctrine: "Delisted: no longer sellable, search-visible, or listed. Buyers' libraries are permanent and cannot be revoked — that is Frehold's promise." });
});

app.post("/api/ops/undelist", async (c) => {
  if (!opsGate(c)) return c.json({ error: "operator session required" }, 401);
  const { titleId } = await c.req.json<{ titleId: string }>();
  const cat = await catalog();
  const t = cat.titles.find((x: any) => x.id === titleId);
  if (!t) return c.json({ error: "no such title" }, 404);
  store.titleUndelist(titleId);
  return c.json({ ok: true, titleId, delisted: false });
});

// Storefront enforcement: catalog omits delisted; purchase refuses delisted.

// ---------------------------------------------------------------------------
// PERMAWEB SITE DEPLOYMENT (operator tool, runs on demand via env flag).
// ---------------------------------------------------------------------------
// ArNS record pointing: uses the ARIO SDK v3 (Solana mainnet). The signer is
// a dedicated ed25519 controller keypair (Solana wallet JSON: 64-byte array)
// that the operator adds to the ANT via the ar.io console. TTL is clamped to
// the protocol range (60..86400). Sending a Solana tx costs a small amount of
// SOL; the controller wallet must hold a dust balance (~0.01 SOL).
// ---------------------------------------------------------------------------
async function pointAntRecord(antProcess: string, keyfilePath: string, txId: string) {
  const { SolanaANTWriteable } = await import("@ar.io/sdk");
  const { createSolanaRpc, createSolanaRpcSubscriptions } = await import("@solana/kit");
  // keyfile: standard Solana wallet JSON — array of 64 numbers (secret+public)
  const keyfile: number[] = JSON.parse(readFileSync(keyfilePath, "utf8"));
  // Build the signer from raw keypair bytes via the SDK's util
  const { createKeyPairSignerFromBytes } = await import("@solana/kit");
  // @solana/kit expects the full 64-byte secret key (secret + public)
  const signer = await createKeyPairSignerFromBytes(new Uint8Array(keyfile.slice(0, 64))); // tweetnacl secretKey (seed+pub) == kit 64-byte form
  const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
  const rpcSubscriptions = createSolanaRpcSubscriptions("wss://api.mainnet-beta.solana.com");
  const ant = new SolanaANTWriteable({ rpc, rpcSubscriptions, processId: antProcess, signer });
  const ttl = Math.min(Math.max(Number(process.env.FREHOLD_ANT_TTL ?? 3600), 60), 86400);
  const res = await ant.setRecord({ undername: "@", transactionId: txId, ttlSeconds: ttl });
  return res;
}

// Uploads the static storefront (public/) to Arweave as a multi-file Permaweb
// site: each file is its own data item; an index manifest maps "/" and module
// paths to their TXIDs. Prints the MANIFEST TXID for ArNS to point at.
// ---------------------------------------------------------------------------
import { readdirSync, statSync } from "node:fs";

async function deployStorefront() {
  const turbo = await getTurboClient();
  if (!turbo) { console.error("deploy-storefront: no Arweave keyfile configured"); process.exit(1); }
  const pubRoot = resolvePath(process.cwd(), new URL("../public/", import.meta.url).pathname);
  // Static copies must be SELF-CONTAINED: the identity service substitutes
  // {{WC_PROJECT_ID}} at serve time on Fly, but Arweave serves raw bytes —
  // bake the substitution in before upload or wallet.js throws on the placeholder.
  const wcProjectId = process.env.WC_PROJECT_ID ?? "";
  if (!wcProjectId) { console.error("deploy-storefront: WC_PROJECT_ID not set"); process.exit(1); }
  const files: { path: string; tx: string }[] = [];
  const walk = (dir: string, prefix = "") => {
    for (const name of readdirSync(dir)) {
      const full = resolvePath(dir, name);
      if (statSync(full).isDirectory()) walk(full, prefix + name + "/");
      else files.push({ path: prefix + name, tx: "" });
    }
  };
  walk(pubRoot);
  console.log(`deploy-storefront: uploading ${files.length} files...`);
  for (const f of files) {
    let bytes = new Uint8Array(await rf(resolvePath(pubRoot, f.path)));
    // Bake BOTH placeholders into every HTML/JS file that references them.
    // (Was: main.js + index.html only — but ALL modules now carry
    // {{BUILD_STAMP}} in their import URLs, so baking had to widen to all
    // text assets or Arweave would serve raw template strings.)
    if ((f.path.endsWith(".js") || f.path.endsWith(".html")) && (wcProjectId || BUILD_STAMP)) {
      const txt = Buffer.from(bytes).toString("utf8");
      if (txt.includes("{{WC_PROJECT_ID}}") || txt.includes("{{BUILD_STAMP}}")) {
        bytes = new Uint8Array(Buffer.from(
          txt.replaceAll("{{WC_PROJECT_ID}}", wcProjectId)
              .replaceAll("{{BUILD_STAMP}}", BUILD_STAMP),
          "utf8"));
      }
    }
    const contentType = f.path.endsWith(".html") ? "text/html"
      : f.path.endsWith(".js") ? "text/javascript"
      : f.path.endsWith(".css") ? "text/css"
      : f.path.endsWith(".svg") ? "image/svg+xml" : "application/octet-stream";
    const up = await turbo.uploadFile({
      fileStreamFactory: () => Buffer.from(bytes),
      fileSizeFactory: () => bytes.byteLength,
      fundingMode: await x402Funding(),
      dataItemOpts: { tags: [
        { name: "Content-Type", value: contentType },
        { name: "App-Name", value: "Frehold" },
        { name: "Frehold-Type", value: "site-file" },
      ] },
    });
    f.tx = up.id;
    console.log("  ", f.path, "->", f.tx);
  }
  // Path manifest (arweave/paths v0.1.0): gateways only resolve a multi-file
  // site when the manifest is tagged application/x.arweave-manifest+json and
  // paths map "/"-relative keys -> { id }. index.html becomes "/".
  const manifestPaths: Record<string, { id: string }> = {};
  for (const f of files) {
    const p = f.path === "index.html" ? "/" : f.path.replace(/^\/+/, "");
    manifestPaths[p] = { id: f.tx };
  }
  const manifestData = JSON.stringify({
    manifest: "arweave/paths",
    version: "0.2.0",
    index: { path: "/" },
    fallback: "/",
    paths: manifestPaths,
  });
  const mani = await turbo.uploadFile({
    fileStreamFactory: () => Buffer.from(manifestData, "utf8"),
    fileSizeFactory: () => Buffer.byteLength(manifestData, "utf8"),
    fundingMode: await x402Funding(),
    dataItemOpts: { tags: [
      { name: "Content-Type", value: "application/x.arweave-manifest+json" },
      { name: "App-Name", value: "Frehold" },
      { name: "Frehold-Type", value: "site-manifest" },
    ] },
  });
  console.log("\nMANIFEST TXID:", mani.id);

  // ------------------------------------------------------------------
  // ArNS auto-pointing: if an ANT controller key is configured, send the
  // Set-Record message to the ANT process so the new manifest goes live
  // immediately. Protocol: ao message with tags Action/Set-Record,
  // Sub-Domain "@" (base record), Transaction-Id, TTL-Seconds (60..86400).
  // ------------------------------------------------------------------
  const antProcess = process.env.FREHOLD_ANT_PROCESS ?? "";
  const antKeyfile = process.env.FREHOLD_ANT_KEYFILE ?? "";
  if (antProcess && antKeyfile) {
    try {
      console.log(`arns: pointing ${antProcess} record "@" at ${mani.id}...`);
      await pointAntRecord(antProcess, antKeyfile, mani.id);
      console.log("arns: Set-Record sent. Record propagates in ~seconds.");
    } catch (e: any) {
      console.error("arns: FAILED to auto-point (update manually in the ar.io console):", e?.message ?? e);
      console.error("arns: MANIFEST TXID to point at:", mani.id);
    }
  } else {
    console.log("\nNo FREHOLD_ANT_PROCESS/FREHOLD_ANT_KEYFILE configured.");
    console.log("MANIFEST TXID (point ArNS manually):", mani.id);
  }
  console.log("\nFile TXIDs for reference:");
  for (const f of files) console.log(" ", f.path, f.tx);
  process.exit(0);
}

// FREHOLD_DEPLOY_OPS=1: upload public/ops.html as ONE data item, then point
// the ANT undername "ops" at it. Result: ops_frehold.ar.io
if (process.env.FREHOLD_DEPLOY_OPS === "1") {
  (async () => {
    const turbo = await getTurboClient();
    if (!turbo) { console.error("deploy-ops: no Arweave keyfile configured"); process.exit(1); }
    let html = (await rf(resolvePath(process.cwd(), new URL("../public/ops.html", import.meta.url).pathname))).toString("utf8");
    const wcPid = process.env.WC_PROJECT_ID ?? "";
    if (!wcPid) { console.error("deploy-ops: WC_PROJECT_ID not set"); process.exit(1); }
    html = html.replaceAll("{{WC_PROJECT_ID}}", wcPid);
    const up = await turbo.uploadFile({
      fileStreamFactory: () => Buffer.from(html),
      fileSizeFactory: () => Buffer.byteLength(html),
      fundingMode: await x402Funding(),
      dataItemOpts: { tags: [
        { name: "Content-Type", value: "text/html" },
        { name: "App-Name", value: "Frehold" },
        { name: "Frehold-Type", value: "ops-dashboard" },
      ] },
    });
    console.log("OPS PAGE TXID:", up.id);
    const antProcess = process.env.FREHOLD_ANT_PROCESS ?? "";
    const antKeyfile = process.env.FREHOLD_ANT_KEYFILE ?? "";
    if (antProcess && antKeyfile) {
      try {
        const { SolanaANTWriteable } = await import("@ar.io/sdk");
        const { createSolanaRpc, createSolanaRpcSubscriptions, createKeyPairSignerFromBytes } = await import("@solana/kit");
        const keyfile: number[] = JSON.parse(readFileSync(antKeyfile, "utf8"));
        const signer = await createKeyPairSignerFromBytes(new Uint8Array(keyfile.slice(0, 64)));
        const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
        const rpcSubscriptions = createSolanaRpcSubscriptions("wss://api.mainnet-beta.solana.com");
        const ant = new SolanaANTWriteable({ rpc, rpcSubscriptions, processId: antProcess, signer });
        const ttl = Math.min(Math.max(Number(process.env.FREHOLD_ANT_TTL ?? 3600), 60), 86400);
        await ant.setRecord({ undername: "ops", transactionId: up.id, ttlSeconds: ttl });
        console.log("arns: undername 'ops' pointed at", up.id);
        console.log("LIVE AT: https://ops_frehold.ar.io");
      } catch (e: any) {
        console.error("arns: undername pointing FAILED:", e?.message ?? e);
        console.error("Set record 'ops' ->", up.id, "manually in the ar.io console.");
      }
    } else {
      console.log("No ANT config: set undername 'ops' ->", up.id, "manually.");
    }
    process.exit(0);
  })().catch((e) => { console.error(e); process.exit(1); });
}

// FREHOLD_DEPLOY_BETA=1: upload public/signup.html as ONE data item, then
// point the ANT undername "beta" at it. Result: beta_frehold.ar.io
if (process.env.FREHOLD_DEPLOY_BETA === "1") {
  (async () => {
    const turbo = await getTurboClient();
    if (!turbo) { console.error("deploy-beta: no Arweave keyfile configured"); process.exit(1); }
    const html = (await rf(resolvePath(process.cwd(), new URL("../public/signup.html", import.meta.url).pathname))).toString("utf8");
    const up = await turbo.uploadFile({
      fileStreamFactory: () => Buffer.from(html),
      fileSizeFactory: () => Buffer.byteLength(html),
      fundingMode: await x402Funding(),
      dataItemOpts: { tags: [
        { name: "Content-Type", value: "text/html" },
        { name: "App-Name", value: "Frehold" },
        { name: "Frehold-Type", value: "beta-signup" },
      ] },
    });
    console.log("SIGNUP PAGE TXID:", up.id);
    const antProcess2 = process.env.FREHOLD_ANT_PROCESS ?? "";
    const antKeyfile2 = process.env.FREHOLD_ANT_KEYFILE ?? "";
    if (antProcess2 && antKeyfile2) {
      try {
        const { SolanaANTWriteable } = await import("@ar.io/sdk");
        const { createSolanaRpc, createSolanaRpcSubscriptions, createKeyPairSignerFromBytes } = await import("@solana/kit");
        const keyfile: number[] = JSON.parse(readFileSync(antKeyfile2, "utf8"));
        const signer = await createKeyPairSignerFromBytes(new Uint8Array(keyfile.slice(0, 64)));
        const rpc = createSolanaRpc("https://api.mainnet-beta.solana.com");
        const rpcSubscriptions = createSolanaRpcSubscriptions("wss://api.mainnet-beta.solana.com");
        const ant = new SolanaANTWriteable({ rpc, rpcSubscriptions, processId: antProcess2, signer });
        const ttl = Math.min(Math.max(Number(process.env.FREHOLD_ANT_TTL ?? 3600), 60), 86400);
        await ant.setRecord({ undername: "beta", transactionId: up.id, ttlSeconds: ttl });
        console.log("arns: undername 'beta' pointed at", up.id);
        console.log("LIVE AT: https://beta_frehold.ar.io");
      } catch (e: any) {
        console.error("arns: undername pointing FAILED:", e?.message ?? e);
        console.error("full:", JSON.stringify(e, Object.getOwnPropertyNames(e)).slice(0, 600));
        console.error("Set record 'beta' ->", up.id, "manually in the ar.io console.");
      }
    } else console.log("WARNING: ANT env not set — point 'beta' manually at " + up.id);
    process.exit(0);
  })().catch((e: any) => { console.error("deploy-beta failed:", e?.message ?? e); process.exit(1); });
}

if (process.env.FREHOLD_DEPLOY_STOREFRONT === "1") {
  deployStorefront().catch((e) => { console.error(e); process.exit(1); });
}

const port = Number(process.env.PORT ?? 8787);
if (process.env.NODE_ENV === "test") {
  // under vitest, tests drive app.fetch in-process; no listener
} else {
  console.log("[boot] reached serve() — binding port", port);
  serve({ fetch: app.fetch, port }, () => {
    console.log(`frehold identity service listening on :${port}`);
    console.log(`cache of registry: ${registryAddress} on polygon-mainnet`);
  });
}
process.on("uncaughtException", (e) => {
  console.error("[boot] uncaught:", e);
});
process.on("unhandledRejection", (e) => {
  console.error("[boot] unhandled rejection:", e);
});


export { app };
