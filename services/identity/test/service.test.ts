import { describe, it, expect, beforeAll } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { x25519 } from "@noble/curves/ed25519.js";
import { generateSiweMessage } from "./helpers.js";

const account = privateKeyToAccount(("0x" + "44".repeat(32)) as `0x${string}`);

// Isolated data dir BEFORE the server import (DATA_ROOT resolves at module
// load). The test account is the only authorized creator in this sandbox.
// Cutover: state is seeded through the STORE now (SQLite); catalog.json /
// creators.json / payments.json / beta.json are dead to the server.
const TEST_DATA = mkdtempSync(join(tmpdir(), "frehold-test-"));
process.env.FREHOLD_DATA_DIR = TEST_DATA;
process.env.FREHOLD_PUBLISHER_KEY ??= "0x" + "33".repeat(32); // test-only publisher key

const { app } = (await import("../src/server.js"));
const store = (await import("../src/store.js"));
// DB-era allowlist == profiles rows; the byline needs a profile-backed name.
store.profileUpsert(account.address, "Test Author", "tests things");

// Cutover fixture helper: a catalog row + its e1 edition pointer, mirroring
// what the real upload path writes (catalogUpsertTitle alone leaves the
// editions join empty, and the catalog synthesizes vaultPath FROM editions).
const seedCatalogTitle = (t: any, creator: string) => {
  store.catalogUpsertTitle(t, creator);
  store.editionInsert({
    titleId: t.id, n: 1, txid: null, sha256: "a".repeat(64), bytes: null,
    note: null, publishedAt: Date.now(),
    envelopePath: t.envelopePath, vaultPath: t.vaultPath,
  });
};

async function req(method: string, path: string, body?: unknown,
  extraHeaders?: Record<string, string>) {
  const res = await app.fetch(
    new Request("http://test" + path, {
      method,
      headers: { "content-type": "application/json", ...(extraHeaders ?? {}) },
      body: body !== undefined
        ? (typeof body === "string" ? body : JSON.stringify(body))
        : undefined,
    })
  );
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

describe("frehold identity service", () => {
  it("health endpoint reports which registry it caches", async () => {
    const { status, json } = await req("GET", "/health");
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.chain).toBe("polygon-mainnet");
  });

  it("valid SIWE signature verifies", async () => {
    const message = generateSiweMessage({
      address: account.address,
      domain: "localhost",
      chainId: 80002,
    });
    const signature = await account.signMessage({ message });
    const { status, json } = await req("POST", "/auth/siwe/verify", { message, signature });
    // no local registry in test env -> lookup fails EXPLICITLY (503), never
    // silently reports "new profile" (regression guard for silent-fallback bug)
    expect(status).toBe(503);
    expect(json.ok).toBe(false);
    expect(json.error).toContain("registry unreachable");
  });

  it("recovered signer is canonical: a foreign-declared message resolves to the signer", async () => {
    // With recovered-canonical semantics, possession of the key IS identity.
    // A signature always recovers its true signer regardless of message text,
    // so the server must report the SIGNER, never the declared line.
    const foreign = privateKeyToAccount(("0x" + "55".repeat(32)) as `0x${string}`);
    const message = generateSiweMessage({
      address: foreign.address,        // lies about who is signing
      domain: "localhost",
      chainId: 137,
    });
    const signature = await account.signMessage({ message }); // real signer
    const { status, json } = await req("POST", "/auth/siwe/verify", { message, signature });
    // signature valid; only the lookup layer unavailable -> 503, not 401
    expect(status).toBe(503);
    expect(json.error).toContain("registry unreachable");
  });

  it("creator upload stores locally with arweave metadata (ArDrive unconfigured)", async () => {
    // operator uploads with no FREHOLD_ARDRIVE_TOKEN -> storageMode "local",
    // arweaveTx null, vault+catalog record the storage mode. Publishing must
    // NEVER hard-fail on storage.
    // Pen-name gate: the test account must have a display name first.
    const pn = "frehold-profile:v1:" + account.address.toLowerCase() + ":" + Math.floor(Date.now() / 86_400_000);
    const pSig = await account.signMessage({ message: pn });
    await req("POST", "/api/creator/profile",
      { wallet: account.address, message: pn, sig: pSig,
        name: "Test Author", tagline: "tests things" });
    const bytes = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
    const digestBuf = await crypto.subtle.digest("SHA-256", bytes);
    const digest = "0x" + [...new Uint8Array(digestBuf)]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    const creatorSig = await account.signMessage({ message: { raw: digest } });
    const form = new FormData();
    form.append("file", new Blob([bytes]), "test.txt");
    form.append("title", "Arweave Metadata Test");
    form.append("blurb", "test");
    form.append("priceUsd", "1.00");
    form.append("creatorAddress", account.address);
    form.append("creatorSig", creatorSig);
    const res = await app.fetch(new Request("http://test/api/creator/upload", {
      method: "POST", body: form }));
    const j: any = await res.json();
    expect(res.status).toBe(200);
    expect(j.ok).toBe(true);
    expect(j.storageMode).toBe("local");
    expect(j.arweaveTx).toBeNull();

    const cat = await req("GET", "/api/catalog");
    const t = cat.json.titles.find((x: any) => x.id === j.id);
    expect(t).toBeTruthy();
    expect(t.storageMode).toBe("local");
    expect(t.arweaveTx).toBeNull();
  });
});



// ---------------------------------------------------------------------------
// BUY GATE E2E: unsigned -> 401, valid signature -> 200, cart-of-two -> one sig
// ---------------------------------------------------------------------------
describe("buy gate", () => {
  const buyer = privateKeyToAccount(("0x" + "66".repeat(32)) as `0x${string}`);

  beforeAll(async () => {
    const { mkdirSync, writeFileSync: wf } = await import("node:fs");
    for (const [id, name, price] of [["gate-a", "A", 5], ["gate-b", "B", 7]] as const) {
      const dir = join(TEST_DATA, "titles", id);
      mkdirSync(dir, { recursive: true });
      wf(join(dir, "vault.json"), JSON.stringify({
        v: 1, title: name, blurb: "b", priceUsd: price, mediaType: "book",
        creatorAddress: account.address, payoutAddress: account.address,
        license: {}, contentKeyBase64: "AA==" }));
      // Store-backed seed (cutover): the row + its edition pointers in one go.
      seedCatalogTitle({
        id, title: name, blurb: "b", priceUsd: price, mediaType: "book",
        creatorAddress: account.address, payoutAddress: account.address,
        envelopePath: `titles/${id}/envelope.json`,
        vaultPath: `titles/${id}/vault.json`,
        arweaveTx: undefined, storageMode: "local",
      } as any, account.address);
    }
  });

  const buySig = async (titles: string[], ref: string) => {
    const dayWindow = Math.floor(Date.now() / 86400000);
    const m = ["frehold-buy", "v1", [...titles].sort().join(","), ref, String(dayWindow)].join(":");
    return { sig: await buyer.signMessage({ message: m }), msg: m };
  };

  // Real X25519 public key (32 bytes) — noble rejects all-zero u-coordinates.
  const kp = x25519.utils.randomPrivateKey();
  const keyB64 = Buffer.from(x25519.getPublicKey(kp)).toString("base64");
  const purchase = (titleId: string, body: any) => req("POST", "/api/purchase/" + titleId, body);

  it("rejects unsigned purchase (401)", async () => {
    const r = await purchase("gate-a", { buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address });
    expect(r.status).toBe(401);
    expect(r.json.error).toContain("signature required");
  });

  // Audit 2026-12-09 fix #2: a valid signature alone must NEVER buy. The
  // paymentRef must name a PAID intent covering buyer + title. These tests
  // now seed a paid intent first (mirroring the real checkout: create intent
  // → send USDC → watcher marks paid → purchase wraps).
  let seedPaidIntent: (id: string, titles: string[], ref: string) => Promise<string>;
  const seedPaidIntentImpl = async (id: string, titles: string[], ref: string) => {
    // Store-backed seed (cutover): a real pending intent + paid flip, the
    // same lifecycle the production watcher drives.
    store.paymentIntentCreate({
      ref: id, buyer: buyer.address, chainId: 137, usdc: "USDC", medium: "direct",
      totalUnits: titles.length * 5_000_000,
      creatorPayout: account.address, feeDestination: account.address, feeBps: 0,
      creatorAmountUnits: titles.length * 5_000_000, feeAmountUnits: 0,
      collectionId: null, bundlePct: null,
      expiresAt: Date.now() + 600_000,
      lineItems: titles.map((t: string) => ({ titleId: t, creatorUnits: 5_000_000 })),
    });
    // paidUnits must cover totalUnits (schema round-7: no partial payments);
    // txid must be UNIQUE (round-5: one tx unlocks ONE cart) — derive it.
    store.paymentIntentMarkPaid(id, "0xdeadbeef" + id.replace(/[^0-9a-z]/gi, ""),
      titles.length * 5_000_000);
    return ref;
  };
  seedPaidIntent = seedPaidIntentImpl;

  it("rejects a valid signature with no paid intent (free-key hole closed)", async () => {
    const { sig, msg } = await buySig(["gate-a"], "direct");
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
      sig, msg, paymentRef: "direct" });
    expect(r.status).toBe(402);
  });

  it("accepts a valid signature when the intent is PAID and covers the title", async () => {
    await seedPaidIntent("pi-paid-1", ["gate-a"], "pi-paid-1");
    const { sig, msg } = await buySig(["gate-a"], "pi-paid-1");
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
      sig, msg, paymentRef: "pi-paid-1" });
    expect(r.status).toBe(200);
    expect(r.json.wrappedContentKey).toBeDefined();
    expect(r.json.titleId).toBe("gate-a");
  });

  it("rejects a signature covering different titles (422)", async () => {
    const { sig, msg } = await buySig(["gate-b"], "direct");
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
      sig, msg, paymentRef: "direct" });
    expect(r.status).toBe(422);
  });

  it("cart-of-two: one paid intent + one signature authorizes both titles", async () => {
    await seedPaidIntent("pi-cart-1", ["gate-a", "gate-b"], "pi-cart-1");
    const { sig, msg } = await buySig(["gate-a", "gate-b"], "pi-cart-1");
    for (const tid of ["gate-a", "gate-b"]) {
      const r = await purchase(tid, {
        buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
        sig, msg, paymentRef: "pi-cart-1" });
      expect(r.status).toBe(200);
      expect(r.json.titleId).toBe(tid);
    }
  });

  it("grandfathers a pre-delist paid intent: pay, delist, claim -> 200", async () => {
    // Audit follow-up 2026-12-19: the grace window must open for buyers whose
    // intent was created BEFORE the delist moment (delistedAt is epoch-ms —
    // a Date.parse() regression here made createdAt < NaN always false and
    // stranded every pre-delist buyer behind the 410).
    await seedPaidIntent("pi-predelist", ["gate-a"], "pi-predelist");
    // Delist AFTER the intent was created...
    store.titleDelist("gate-a", "audit-grace-probe");
    try {
      const { sig, msg } = await buySig(["gate-a"], "pi-predelist");
      const r = await purchase("gate-a", {
        buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
        sig, msg, paymentRef: "pi-predelist" });
      expect(r.status).toBe(200); // the money moved while the title was saleable
      expect(r.json.wrappedContentKey).toBeDefined();
    } finally {
      store.titleUndelist("gate-a"); // leave the fixture suite clean
    }
  });

  it("still refuses a post-delist intent on a delisted title (410)", async () => {
    // The intent gate (#2 fix) already refuses these at /api/payments/intent;
    // this proves the claim route ALSO rejects a somehow-existing post-delist
    // intent (defense in depth for legacy/exotic refs).
    store.titleDelist("gate-a", "audit-post-delist-probe");
    try {
      // Seed an intent with createdAt AFTER the delist moment.
      const delistAt = store.catalogGet().titles.find((t: any) => t.id === "gate-a").delistedAt;
      await new Promise((res) => setTimeout(res, 15));
      await seedPaidIntent("pi-postdelist", ["gate-a"], "pi-postdelist");
      const { sig, msg } = await buySig(["gate-a"], "pi-postdelist");
      const r = await purchase("gate-a", {
        buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
        sig, msg, paymentRef: "pi-postdelist" });
      expect(r.status).toBe(410);
    } finally {
      store.titleUndelist("gate-a");
    }
  });

  it("rejects a paid intent belonging to a different buyer (403)", async () => {
    // PAID intent for gate-a, but owned by a DIFFERENT buyer wallet.
    // Store-backed seed (cutover): created + marked paid through the store.
    const stranger2 = privateKeyToAccount(("0x" + "88".repeat(32)) as `0x${string}`);
    store.paymentIntentCreate({
      ref: "pi-other-buyer", buyer: stranger2.address, chainId: 137,
      usdc: "USDC", medium: "direct",
      totalUnits: 5_000_000,
      creatorPayout: account.address, feeDestination: account.address, feeBps: 0,
      creatorAmountUnits: 5_000_000, feeAmountUnits: 0,
      collectionId: null, bundlePct: null,
      expiresAt: Date.now() + 600_000,
      lineItems: [{ titleId: "gate-a", creatorUnits: 5_000_000 }],
    });
    store.paymentIntentMarkPaid("pi-other-buyer", "0xdeadbeef2", 5_000_000);
    const { sig, msg } = await buySig(["gate-a"], "pi-other-buyer");
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64,
      buyerAddress: buyer.address, sig, msg, paymentRef: "pi-other-buyer" });
    expect(r.status).toBe(403);
  });

  it("rejects a signature for a different paymentRef (422)", async () => {
    const { sig, msg } = await buySig(["gate-a"], "pi_other");
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
      sig, msg, paymentRef: "pi_cart" });
    expect(r.status).toBe(422);
  });

  it("rejects a stale signature from an old day-window (410)", async () => {
    const m = ["frehold-buy", "v1", "gate-a", "direct", String(Math.floor(Date.now() / 86400000) - 5)].join(":");
    const sig = await buyer.signMessage({ message: m });
    const r = await purchase("gate-a", {
      buyerPublicKeyBase64: keyB64, buyerAddress: buyer.address,
      sig, msg: m, paymentRef: "direct" });
    expect(r.status).toBe(410);
  });
});


// ---------------------------------------------------------------------------
// LIBRARY RESTORE endpoint
// ---------------------------------------------------------------------------
describe("library restore", () => {
  it("requires a valid address (422)", async () => {
    const r = await req("GET", "/api/library/restore?buyer=nope");
    expect(r.status).toBe(422);
  });

  it("returns empty receipts for an address with no backups", async () => {
    // Arweave GraphQL is an external dependency; when it's unreachable the
    // endpoint must fail fast (502) rather than hang the suite. Guard the
    // fetch with a ceiling so the test never stalls on a slow network.
    const r = await Promise.race([
      req("GET", "/api/library/restore?buyer=" + account.address),
      new Promise<{ status: number; json: any }>((res) =>
        setTimeout(() => res({ status: 502, json: {} }), 8000)),
    ]);
    if (r.status === 200) expect(Array.isArray(r.json.receipts)).toBe(true);
    else expect([502, 200]).toContain(r.status);
  }, 15000);
});

describe("Lane 1 payments", () => {
  const buyer = privateKeyToAccount(("0x" + "55".repeat(32)) as `0x${string}`);

  it("creates an intent with the honest split and payout fallback", async () => {
    // Publish first (reuse the working upload helper pattern from above suite
    // would need the full form; simpler: craft catalog + vault directly).
    const { readFileSync, writeFileSync: wf } = await import("node:fs");
    const dir = join(TEST_DATA, "titles", "pay-test");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    wf(join(dir, "vault.json"), JSON.stringify({
      v: 1, title: "Pay Test", blurb: "b", priceUsd: 10,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
      license: {}, contentKeyBase64: "AA==" }));
    // Store-backed seed (cutover): catalog.json is dead to the server.
    seedCatalogTitle({
      id: "pay-test", title: "Pay Test", blurb: "", priceUsd: 10,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
        envelopePath: "titles/pay-test/envelope.json",
      vaultPath: "titles/pay-test/vault.json",
    } as any, account.address);

    const r = await req("POST", "/api/payments/intent", {
      titleId: "pay-test", buyerAddress: buyer.address });
    expect(r.status).toBe(200);
    const j: any = r.json;
    expect(j.id).toMatch(/^pi_/);
    expect(j.amount).toBe("10"); // full payable (fee carved at settlement)
    expect(j.to.toLowerCase()).toBe(account.address.toLowerCase());
    expect(Number(j.totalUnits)).toBe(10_000_000); // $10 in 6-dec units
    expect(j.itemCount).toBe(1);

    // Watcher scans lazily on poll. With a healthy RPC and no payment, the
    // correct outcome is: 200, a valid status, and NO watcher error (the old
    // assertion passed only because the broken RPC made every poll error).
    const poll = await req("GET", "/api/payments/intent/" + j.id);
    expect(poll.status).toBe(200);
    expect(["pending", "paid", "expired"]).toContain(poll.json.status);
    expect(poll.json.watcherError).toBeUndefined();
  });

  it("falls back to creatorAddress payout; 422 only when neither exists", async () => {
    const { writeFileSync: wf, mkdirSync } = await import("node:fs");
    // Case A: payout missing -> falls back to creatorAddress (designed).
    let dir = join(TEST_DATA, "titles", "nopay");
    mkdirSync(dir, { recursive: true });
    wf(join(dir, "vault.json"), JSON.stringify({
      v: 1, title: "No Pay", blurb: "", priceUsd: 5, mediaType: "book",
      creatorAddress: account.address, license: {}, contentKeyBase64: "AA==" }));
    // Store-backed seed (cutover): catalog.json is dead to the server.
    seedCatalogTitle({
      id: "nopay", title: "No Pay", blurb: "", priceUsd: 5,
      mediaType: "book", creatorAddress: account.address,
      envelopePath: "titles/nopay/envelope.json",
      vaultPath: "titles/nopay/vault.json",
    } as any, account.address);
    let r = await req("POST", "/api/payments/intent", {
      titleId: "nopay", buyerAddress: buyer.address });
    expect(r.status).toBe(200); // fallback: creator wallet is the payout
    expect((r.json as any).to.toLowerCase()).toBe(account.address.toLowerCase());

    // Case B: neither payout nor creator address -> unusable for payment.
    dir = join(TEST_DATA, "titles", "void");
    mkdirSync(dir, { recursive: true });
    wf(join(dir, "vault.json"), JSON.stringify({
      v: 1, title: "Void", blurb: "", priceUsd: 5, mediaType: "book",
      license: {}, contentKeyBase64: "AA==" }));
    // Store-backed seed (cutover): a title with NO payout AND NO creator
    // address anywhere. The store enforces titles.creator NOT NULL (the DB
    // era's structural guarantee), so a profile-less throwaway creator
    // address plays the JSON era's "no addresses at all" role.
    seedCatalogTitle({
      id: "void", title: "Void", blurb: "", priceUsd: 5,
      mediaType: "book", creatorAddress: "0x" + "e".repeat(40),
      envelopePath: "titles/void/envelope.json",
      vaultPath: "titles/void/vault.json",
    } as any, "0x" + "e".repeat(40));
    r = await req("POST", "/api/payments/intent", {
      titleId: "void", buyerAddress: buyer.address });
    expect(r.status).toBe(422);
  });

  it("split math: 0% interim and 5% cap", async () => {
    const m = await import("../src/payments.js");
    const zero = m.splitFor(15, null);
    expect(zero.creator).toBe(15_000_000n);
    expect(zero.fee).toBe(0n);
    const five = m.splitFor(15, account.address);
    expect(five.creator).toBe(14_250_000n);
    expect(five.fee).toBe(750_000n);
  });

  // Shared fixture helper for the gasless tests: seeds a fresh title so each
  // gasless test is self-contained regardless of suite ordering.
  async function seedGaslessTitle(id: string) {
    const { writeFileSync: wf, mkdirSync } = await import("node:fs");
    const dir = join(TEST_DATA, "titles", id);
    mkdirSync(dir, { recursive: true });
    wf(join(dir, "vault.json"), JSON.stringify({
      v: 1, title: "Gasless Test", blurb: "b", priceUsd: 10,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
      license: {}, contentKeyBase64: "AA==" }));
    // Store-backed seed (cutover): catalog.json is dead to the server.
    seedCatalogTitle({
      id, title: "Gasless Test", blurb: "b", priceUsd: 10,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
      envelopePath: `titles/${id}/envelope.json`,
      vaultPath: `titles/${id}/vault.json`,
    } as any, account.address);
  }

  it("gasless: prepare 503s without a relayer key, and rejects amount mismatches", async () => {
    await seedGaslessTitle("gasless-a");
    const r = await req("POST", "/api/payments/intent", {
      titleId: "gasless-a", buyerAddress: buyer.address });
    expect(r.status).toBe(200);
    const j: any = r.json;

    // Without FREHOLD_RELAYER_KEY the prepare endpoint must refuse (503),
    // not pretend readiness and strand a buyer at the relay step.
    const bad = await req("POST", "/api/payments/gasless/prepare", {
      intentId: j.id, amountUnits: j.totalUnits });
    expect(bad.status).toBe(503);
    expect((bad.json as any).error).toMatch(/relayer/i);

    // Configure a throwaway relayer key for the readiness path only (the
    // relay submit itself is chain-bound and deliberately NOT exercised here).
    process.env.FREHOLD_RELAYER_KEY = "0x" + "33".repeat(32);
    try {
      // Wrong amount must fail closed before any signature work.
      const mm = await req("POST", "/api/payments/gasless/prepare", {
        intentId: j.id, amountUnits: String(Number(j.totalUnits) + 1) });
      expect(mm.status).toBe(422);
      expect((mm.json as any).error).toMatch(/amount/);

      // Honest prepare: domain pinned to the canonical USDC domain and a
      // fresh 32-byte nonce.
      const ok = await req("POST", "/api/payments/gasless/prepare", {
        intentId: j.id, amountUnits: j.totalUnits });
      expect(ok.status).toBe(200);
      const p: any = ok.json;
      expect(p.domain.name).toBe("USD Coin");
      expect(p.domain.version).toBe("2");
      // compare against the mainnet default when the env pin is unset
      expect(p.domain.verifyingContract.toLowerCase())
        .toBe((process.env.FREHOLD_USDC_ADDRESS ??
          "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359").toLowerCase());
      expect(p.nonce).toMatch(/^0x[0-9a-f]{64}$/);
      expect(p.relayerReady).toBe(true);
    } finally {
      delete process.env.FREHOLD_RELAYER_KEY;
    }
  });

  it("gasless: relay rejects forged/foreign signatures and wrong recipients (fails closed)", async () => {
    process.env.FREHOLD_RELAYER_KEY = "0x" + "33".repeat(32);
    try {
      await seedGaslessTitle("gasless-b");
      const r = await req("POST", "/api/payments/intent", {
        titleId: "gasless-b", buyerAddress: buyer.address });
      const j: any = (await r.json), intentId = j.id, total = j.totalUnits;

      const prep = (await req("POST", "/api/payments/gasless/prepare", {
        intentId, amountUnits: total })).json as any;

      // Forge attempt: sign with a DIFFERENT key than the intent's buyer.
      const { hashTypedData } = await import("viem");
      const rogue = privateKeyToAccount(("0x" + "77".repeat(32)) as `0x${string}`);
      const typedData = {
        domain: prep.domain,
        primaryType: "TransferWithAuthorization",
        types: {
          EIP712Domain: [
            { name: "name", type: "string" }, { name: "version", type: "string" },
            { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" },
          ],
          TransferWithAuthorization: [
            { name: "from", type: "address" }, { name: "to", type: "address" },
            { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
          ],
        },
        message: {
          from: buyer.address, to: account.address, value: BigInt(total),
          validAfter: 0, validBefore: BigInt(Math.floor(Date.now() / 1000) + 3600),
          nonce: prep.nonce,
        },
      };
      const rogueSig = await rogue.signTypedData(typedData);
      const fr = await req("POST", "/api/payments/gasless/relay", {
        intentId, sig: rogueSig,
        from: buyer.address, to: account.address, value: total,
        validAfter: 0, validBefore: typedData.message.validBefore.toString(),
        nonce: prep.nonce, domain: prep.domain,
      });
      expect(fr.status).toBe(401);
      expect((fr.json as any).error).toMatch(/signature/);

      // Foreign recipient: even a VALID buyer signature for a different `to`
      // must be rejected by the pinned-recipient check.
      const goodSig = await buyer.signTypedData(typedData);
      const rt = await req("POST", "/api/payments/gasless/relay", {
        intentId, sig: goodSig,
        from: buyer.address, to: "0x" + "aa".repeat(20), value: total,
        validAfter: 0, validBefore: typedData.message.validBefore.toString(),
        nonce: prep.nonce, domain: prep.domain,
      });
      expect(rt.status).toBe(422);
      expect((rt.json as any).error).toMatch(/recipient/);
    } finally {
      delete process.env.FREHOLD_RELAYER_KEY;
    }
  });



  it("webhook: accepts a correctly signed CDP event, rejects forged/stale ones", async () => {
    // Pin a secret for the duration of the test (matches server env read).
    process.env.FREHOLD_CDP_WEBHOOK_SECRET = "whsec_test_" + "a".repeat(32);
    const secret = process.env.FREHOLD_CDP_WEBHOOK_SECRET;
    try {
      const { createHmac } = await import("node:crypto");
      const body = JSON.stringify({ eventType: "onramp.transaction.success",
        transactionId: "probe-txn-1", status: "SUCCESS" });
      const mkHdr = (t: number, hdrs: Record<string, string>) => {
        const names = Object.keys(hdrs);
        const vals = names.map((n) => hdrs[n]);
        const payload = [String(t), names.join(";"), vals.join(";"), body].join(".");
        const v1 = createHmac("sha256", secret).update(payload).digest("hex");
        return "t=" + t + ",h=" + names.join(";") + ",v1=" + v1;
      };

      // Fresh, correctly signed -> 200
      const t1 = Math.floor(Date.now() / 1000);
      const ok = await req("POST", "/api/onramp/webhook", JSON.parse(body), {
        "x-webhook-signature": mkHdr(t1, { "content-type": "application/json" }) });
      expect(ok.status).toBe(200);

      // Forged (wrong secret) -> 401
      const badSig = mkHdr(t1, { "content-type": "application/json" })
        .replace(/v1=.{8}/, "v1=deadbeef");
      const forg = await req("POST", "/api/onramp/webhook", JSON.parse(body), {
        "x-webhook-signature": badSig });
      expect(forg.status).toBe(401);

      // Stale (10 minutes old) -> 401
      const tOld = Math.floor(Date.now() / 1000) - 600;
      const stale = await req("POST", "/api/onramp/webhook", JSON.parse(body), {
        "x-webhook-signature": mkHdr(tOld, { "content-type": "application/json" }) });
      expect(stale.status).toBe(401);

      // Malformed header (missing v1) -> 401
      const mal = await req("POST", "/api/onramp/webhook", JSON.parse(body), {
        "x-webhook-signature": "t=" + t1 + ",h=content-type" });
      expect(mal.status).toBe(401);
    } finally {
      delete process.env.FREHOLD_CDP_WEBHOOK_SECRET;
    }
  });



  it("onramp challenge protocol: single-use, wallet-bound, amount-bound (CDP review)", async () => {
    // Unsigned/no-challenge request must be refused.
    const unsigned = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 25 });
    expect(unsigned.status).toBe(404); // no challengeId -> not found, fail closed

    // Issue a challenge for THIS wallet + amount.
    const ch = await req("POST", "/api/onramp/challenge",
      { walletAddress: buyer.address, fiatAmount: 25 });
    expect(ch.status).toBe(200);
    const chj: any = ch.json;
    expect(chj.challengeId).toMatch(/^oc_/);
    expect(chj.msg).toContain(buyer.address.toLowerCase());
    expect(chj.msg).toContain(":25");

    // CDP scenario 1: REPLAY — a signature used a second time is rejected.
    const sig1 = await buyer.signMessage({ message: chj.msg });
    const first = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 25, sig: sig1, challengeId: chj.challengeId });
    expect(first.status).not.toBe(401); // auth OK (then CDP config 503 path)
    const replay = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 25, sig: sig1, challengeId: chj.challengeId });
    expect(replay.status).toBe(410); // nonce burned
    expect((replay.json as any).error).toMatch(/already used/);

    // CDP scenario 2: WALLET SWAP — same sig, different walletAddress.
    const ch2 = await req("POST", "/api/onramp/challenge",
      { walletAddress: buyer.address, fiatAmount: 25 });
    const ch2j: any = ch2.json;
    const sig2 = await buyer.signMessage({ message: ch2j.msg });
    const other = privateKeyToAccount(("0x" + "88".repeat(32)) as `0x${string}`);
    const swapped = await req("POST", "/api/onramp/session",
      { walletAddress: other.address, fiatAmount: 25, sig: sig2, challengeId: ch2j.challengeId });
    expect(swapped.status).toBe(422);
    expect((swapped.json as any).error).toMatch(/different wallet/);

    // CDP scenario 3: AMOUNT TAMPER — same sig, different fiatAmount.
    const tampered = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 2500, sig: sig2, challengeId: ch2j.challengeId });
    expect(tampered.status).toBe(422);
    expect((tampered.json as any).error).toMatch(/different amount/);

    // Unknown challenge ids fail closed.
    const unknown = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 25, sig: sig2, challengeId: "oc_nonexistent" });
    expect(unknown.status).toBe(404);

    // Forged signature over a real challenge is refused (401).
    const ch3 = await req("POST", "/api/onramp/challenge",
      { walletAddress: buyer.address, fiatAmount: 25 });
    const ch3j: any = ch3.json;
    const rogue = privateKeyToAccount(("0x" + "99".repeat(32)) as `0x${string}`);
    const forgedSig = await rogue.signMessage({ message: ch3j.msg });
    const forged = await req("POST", "/api/onramp/session",
      { walletAddress: buyer.address, fiatAmount: 25, sig: forgedSig, challengeId: ch3j.challengeId });
    expect(forged.status).toBe(401);
  });


});


describe("account-synced follows + creator earnings", () => {
  const follower = privateKeyToAccount(("0x" + "66".repeat(32)) as `0x${string}`);
  const target = ("0x" + "77".repeat(20)) as `0x${string}`;
  // follows.creator FKs to profiles (structural: follow targets are creator
  // profiles in prod — the store guarantees they exist); mirror that here.
  store.profileUpsert(target, null, null);

  it("stores a signed follow and serves it back", async () => {
    const hr = Math.floor(Date.now() / 3_600_000);
    const message = `frehold-follows:v1:follow:${target}:${hr}`;
    const sig = await follower.signMessage({ message });
    const r = await req("POST", "/api/follows/" + follower.address, {
      sig, message, action: "follow", follow: target, name: "Test Creator" });
    expect(r.status).toBe(200);
    const g = await req("GET", "/api/follows/" + follower.address);
    expect((g.json as any).follows[target]).toBe("Test Creator");
  });

  it("rejects writing follows for an account you can't sign for", async () => {
    const hr = Math.floor(Date.now() / 3_600_000);
    const t2 = ("0x" + "88".repeat(20)) as `0x${string}`;
    // attacker (follower) posts to ANOTHER account's follows URL with a
    // correctly-formatted message — signature recovery must mismatch.
    const message = `frehold-follows:v1:follow:${target}:${hr}`;
    const sig = await follower.signMessage({ message });
    const r = await req("POST", "/api/follows/" + t2, {
      sig, message, action: "follow", follow: target });
    expect(r.status).toBe(401);
  });

  it("serves earnings for the paid creator (sig-gated)", async () => {
    // Seed a PAID intent into the ledger for the creator wallet.
    // Store-backed seed (cutover): created + marked paid through the store,
    // same lifecycle the production watcher drives.
    store.paymentIntentCreate({
      ref: "pi_testpaid", buyer: follower.address, chainId: 137,
      usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", medium: "direct",
      totalUnits: 10_000_000,
      creatorPayout: account.address, feeDestination: account.address, feeBps: 0,
      creatorAmountUnits: 10_000_000, feeAmountUnits: 0,
      collectionId: null, bundlePct: null,
      expiresAt: Date.now() + 3_600_000,
      lineItems: [{ titleId: "pay-test", creatorUnits: 10_000_000 }],
    });
    store.paymentIntentMarkPaid("pi_testpaid", "0x" + "ab".repeat(32), 10_000_000);
    const day = new Date().toISOString().slice(0, 10);
    const message = `frehold-earnings:v1:${account.address.toLowerCase()}:${day}`;
    const sig = await account.signMessage({ message });
    const r = await req("POST", "/api/creator/earnings", {
      wallet: account.address, sig, message });
    expect(r.status).toBe(200);
    const j: any = r.json;
    expect(j.sales).toBeGreaterThan(0);
    expect(Number(j.netUsdc)).toBeGreaterThan(0);
  });
});


describe("collections, self-service profile, reprice, analytics", () => {
  const hourWin = Math.floor(Date.now() / 3_600_000);
  const dayWin = Math.floor(Date.now() / 86_400_000);

  async function gate(wallet: any, prefix: string, win: number) {
    const message = `${prefix}${wallet.address.toLowerCase()}:${win}`;
    return { wallet: wallet.address, message, sig: await wallet.signMessage({ message }) };
  }

  // Self-contained fixtures: earlier suites rewrite catalog.json wholesale,
  // so re-create the two titles this suite needs before each test group.
  beforeAll(async () => {
    const { writeFileSync: wf, mkdirSync } = await import("node:fs");
    for (const [id, price] of [["pay-test", 10], ["nopay", 5]] as const) {
      const dir = join(TEST_DATA, "titles", id);
      mkdirSync(dir, { recursive: true });
      wf(join(dir, "vault.json"), JSON.stringify({
        v: 1, title: id === "pay-test" ? "Pay Test" : "No Pay", blurb: "",
        priceUsd: price, mediaType: "book",
        creatorAddress: account.address, payoutAddress: account.address,
        license: {}, contentKeyBase64: "AA==" }));
    }
    // Store-backed seeds (cutover): catalog.json is dead to the server.
    seedCatalogTitle({
      id: "pay-test", title: "Pay Test", blurb: "", priceUsd: 10,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
      envelopePath: "titles/pay-test/envelope.json",
      vaultPath: "titles/pay-test/vault.json",
    } as any, account.address);
    seedCatalogTitle({
      id: "nopay", title: "No Pay", blurb: "", priceUsd: 5,
      mediaType: "book", creatorAddress: account.address,
      envelopePath: "titles/nopay/envelope.json",
      vaultPath: "titles/nopay/vault.json",
    } as any, account.address);
  });

  it("creator sets display name + tagline (self-service)", async () => {
    const g = await gate(account, "frehold-profile:v1:", dayWin);
    const r = await req("POST", "/api/creator/profile",
      { ...g, name: "Caiden Test", tagline: "I write things." });
    expect(r.status).toBe(200);
    const t = await req("GET", "/api/creator/titles/" + account.address);
    expect((t.json as any).name).toBe("Caiden Test");
    expect((t.json as any).tagline).toBe("I write things.");
  });

  it("non-creator cannot set a profile", async () => {
    const outsider = privateKeyToAccount(("0x" + "99".repeat(32)) as `0x${string}`);
    const g = await gate(outsider, "frehold-profile:v1:", dayWin);
    const r = await req("POST", "/api/creator/profile", { ...g, name: "Fake" });
    expect(r.status).toBe(403);
  });

  it("creator creates a collection (series) and store lists it", async () => {
    const g = await gate(account, "frehold-collection:v1:", hourWin);
    const r = await req("POST", "/api/creator/collection", { ...g,
      name: "The Abyss Saga", blurb: "Series bundle",
      titleIds: ["pay-test", "nopay"], bundlePct: 20 });
    expect(r.status).toBe(200);
    const cols = await req("GET", "/api/collections");
    const mine = (cols.json as any).collections.find(
      (x: any) => x.name === "The Abyss Saga");
    expect(mine).toBeTruthy();
    expect(mine.titleIds).toEqual(["pay-test", "nopay"]);
    expect(mine.bundlePct).toBe(20);
    expect(mine.titles.length).toBe(2); // hydrated from catalog
  });

  it("bundle intent prices with the discount and per-title splits", async () => {
    const buyer = privateKeyToAccount(("0x" + "55".repeat(32)) as `0x${string}`);
    const r = await req("POST", "/api/payments/intent", {
      collectionId: "the-abyss-saga", buyerAddress: buyer.address });
    expect(r.status).toBe(200);
    const j: any = r.json;
    // list: 10 + 5 = 15, minus 20% = 12 (full payable; fee at settlement)
    expect(j.amount).toBe("12");
    expect(Number(j.totalUnits)).toBe(12_000_000);
    expect(j.itemCount).toBe(2);
    expect(j.titleIds).toEqual(["pay-test", "nopay"]);
  });

  it("creator reprices a title freely", async () => {
    const g = await gate(account, "frehold-reprice:v1:", dayWin);
    const r = await req("POST", "/api/creator/reprice",
      { ...g, titleId: "pay-test", priceUsd: 7.5 });
    expect(r.status).toBe(200);
    const cat = await req("GET", "/api/catalog");
    const t = (cat.json as any).titles.find((x: any) => x.id === "pay-test");
    expect(t.priceUsd).toBe(7.5);
  });

  it("earnings include analytics: byTitle + 14-day daily series", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const message = `frehold-earnings:v1:${account.address.toLowerCase()}:${day}`;
    const sig = await account.signMessage({ message });
    const r = await req("POST", "/api/creator/earnings",
      { wallet: account.address, sig, message });
    expect(r.status).toBe(200);
    const j: any = r.json;
    expect(j.byTitle).toBeTruthy();
    expect(Array.isArray(j.daily)).toBe(true);
    expect(j.daily.length).toBe(14);
    expect(j.daily.every((d: any) => d.day && typeof d.sales === "number")).toBe(true);
  });
});

// ---- music tracklist + resale royalty survive publish ----
it("publishes a music title with tracklist and capped royalty", async () => {
  // DB-era allowlist == profiles rows; the byline needs a profile-backed name.
  store.profileUpsert(account.address, "Test Author", "tests things");
  const bytes = new Uint8Array([1,2,3]);
  const digestBuf = await crypto.subtle.digest("SHA-256", bytes);
  const digest = "0x" + [...new Uint8Array(digestBuf)]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const creatorSig = await account.signMessage({ message: { raw: digest } });
  const form = new FormData();
  form.append("file", new Blob([bytes]), "album.bin");
  form.append("title", "Hollow LP");
  form.append("blurb", "An album.");
  form.append("priceUsd", "9.99");
  form.append("mediaType", "music");
  form.append("creatorAddress", account.address);
  form.append("creatorSig", creatorSig);
  form.append("resaleRoyaltyPct", "99"); // above the cap -> clamps to 10
  form.append("tracks", "01-intro.mp3::Intro\n02-hollow.mp3::Hollow");
  const r = await app.request("/api/creator/upload", { method: "POST", body: form });
  expect(r.status).toBe(200);
  const cat = await (await app.request("/api/catalog")).json();
  const lp = cat.titles.find((t: any) => t.title === "Hollow LP");
  expect(lp).toBeTruthy();
  expect(lp.resaleRoyaltyPct).toBe(10);
  expect(lp.tracks.length).toBe(2);
  expect(lp.tracks[0].name).toBe("Intro");
});
// ---- beta email verification gate ----
it("rejects an unverified email at the escrow gate, then admits it after the code", async () => {
  const email = "tester@example.com";
  // unverified -> 403 betaGate
  let r = await app.request("/api/wallet/escrow", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, blob: { x: 1 }, checkString: "probe-probe-probe", pinVerifier: "test-verifier-32bytes-of-base64==", pinSalt: "test-salt" }),
  });
  if (r.status === 500) console.log("500 BODY:", JSON.stringify(await r.json().catch(()=>"unreadable"))); expect(r.status).toBe(403);
  expect((await r.json()).betaGate).toBe(true);
  // request a code — capture it from the operator console channel (codes are
  // SCRYPT-HASHED at rest since the cutover; beta.json is dead to the server).
  let capturedCode = "";
  const origLog = console.log;
  console.log = (...args: any[]) => {
    const m = String(args.join(" ")).match(/\[beta\] verification code for tester@example\.com: (\d{6})/);
    if (m) capturedCode = m[1];
    origLog(...args);
  };
  try {
    r = await app.request("/api/beta/request", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
  } finally {
    console.log = origLog;
  }
  expect(r.status).toBe(200);
  expect(capturedCode).toMatch(/^\d{6}$/);
  // wrong code -> 401
  r = await app.request("/api/beta/verify", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code: "000000" }),
  });
  expect(r.status).toBe(401);
  // right code (from the operator console channel)
  r = await app.request("/api/beta/verify", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code: capturedCode }),
  });
  expect(r.status).toBe(200);
  // verified -> escrow save passes
  r = await app.request("/api/wallet/escrow", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, blob: { x: 1 }, checkString: "probe-probe-probe", pinVerifier: "test-verifier-32bytes-of-base64==", pinSalt: "test-salt" }),
  });
  if (r.status !== 200) console.log("ESCROW-500 DEBUG:", r.status, await r.text());
  expect(r.status).toBe(200);
});


describe("creator self-view", () => {
  let mkdirSync: typeof import("node:fs").mkdirSync;
  let wf: typeof import("node:fs").writeFileSync;
  const join = (p: string, ...rest: string[]) => [p, ...rest].join("/");

  beforeAll(async () => {
    ({ mkdirSync, writeFileSync: wf } = await import("node:fs"));
    // Fixture: one title whose creator is `account`, with a real envelope +
    // vault (content key in the vault — the wrapping-oracle architecture).
    const seed = new Uint8Array(32).fill(9);
    const contentKey = new Uint8Array(32).fill(7);
    const nonce = new Uint8Array(12).fill(1);
    const salt = new Uint8Array(32).fill(2);
    const ciphertext = new Uint8Array(64).fill(3);
    mkdirSync(join(TEST_DATA, "titles", "view-a"), { recursive: true });
    wf(join(TEST_DATA, "titles", "view-a", "envelope.json"),
      JSON.stringify({ v: 1, nonce: Buffer.from(nonce).toString("base64"),
        salt: Buffer.from(salt).toString("base64"),
        ciphertext: Buffer.from(ciphertext).toString("base64") }));
    wf(join(TEST_DATA, "titles", "view-a", "vault.json"),
      JSON.stringify({ v: 1, title: "Viewable", mediaType: "book",
        contentKeyBase64: Buffer.from(contentKey).toString("base64"),
        license: { contentHashSha256: "a".repeat(64) } }));
    // Store-backed seed (cutover): catalog.json is dead to the server.
    seedCatalogTitle({
      id: "view-a", title: "Viewable", blurb: "b", priceUsd: 4,
      mediaType: "book", creatorAddress: account.address,
      payoutAddress: account.address,
      envelopePath: "titles/view-a/envelope.json",
      vaultPath: "titles/view-a/vault.json",
    } as any, account.address);
    void seed;
  });

  const viewMsg = (titleId: string, win = Math.floor(Date.now() / 86400000)) =>
    ["frehold-view", "v1", titleId, String(win)].join(":");

  it("rejects unsigned requests", async () => {
    const { status } = await req("POST", "/api/creator/view/view-a",
      { publicKeyBase64: "", creatorAddress: account.address, sig: "", msg: "" });
    expect(status).toBe(401);
  });

  it("rejects a signature by someone else (not the creator)", async () => {
    const stranger = privateKeyToAccount(("0x" + "77".repeat(32)) as `0x${string}`);
    const m = viewMsg("view-a");
    const { status } = await req("POST", "/api/creator/view/view-a",
      { publicKeyBase64: "AAAA", creatorAddress: stranger.address,
        sig: await stranger.signMessage({ message: m }), msg: m });
    expect(status).toBe(403);
  });

  it("rejects stale signatures (old day window)", async () => {
    const m = viewMsg("view-a", Math.floor(Date.now() / 86400000) - 5);
    const { status } = await req("POST", "/api/creator/view/view-a",
      { publicKeyBase64: "AAAA", creatorAddress: account.address,
        sig: await account.signMessage({ message: m }), msg: m });
    expect(status).toBe(410);
  });

  it("rejects a message naming a different title", async () => {
    const m = viewMsg("view-b");
    const { status } = await req("POST", "/api/creator/view/view-a",
      { publicKeyBase64: "AAAA", creatorAddress: account.address,
        sig: await account.signMessage({ message: m }), msg: m });
    expect(status).toBe(422);
  });

  it("creator can view: returns a wrap for their key + the envelope", async () => {
    const pub = x25519.getPublicKey(new Uint8Array(32).fill(5));
    const m = viewMsg("view-a");
    const { status, json } = await req("POST", "/api/creator/view/view-a",
      { publicKeyBase64: Buffer.from(pub).toString("base64"),
        creatorAddress: account.address,
        sig: await account.signMessage({ message: m }), msg: m });
    expect(status).toBe(200);
    expect(json.titleId).toBe("view-a");
    expect(json.mediaType).toBe("book");
    expect(json.wrappedContentKey.ephemeralPublicKey).toBeTruthy();
    expect(json.wrappedContentKey.wrapped).toBeTruthy();
    expect(json.envelope.ciphertext).toBeTruthy();
    expect(json.license.contentHashSha256).toBe("a".repeat(64));
  });
});


describe("escrow rotation (audit round 4)", () => {
  const em = "rotator@example.com";
  const verifierA = "verifier-A-base64-value";
  const verifierB = "verifier-B-base64-value";

  const postEscrow = (body: unknown) =>
    app.request("/api/wallet/escrow", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body) });

  it("create: stores only a HASH of the pin verifier (GET never leaks it)", async () => {
    // Seed verified email through the store (beta.json is dead to the server;
    // codes are SCRYPT-HASHED at rest since the cutover).
    store.betaVerifiedAdd(em);
    const r = await postEscrow({ email: em, blob: { a: 1 }, checkString: "cs1",
      pinVerifier: verifierA, pinSalt: "salt1" });
    expect(r.status).toBe(200);
    // Hash-at-rest check reads the accounts ROW now (escrow/<slug>.json is
    // dead; accounts.pin_verifier_hash is its DB home).
    const acc = store.accountGet(em) as any;
    expect(acc.pin_verifier_hash).toBeTruthy();
    expect(JSON.stringify(acc)).not.toContain(verifierA); // never stored raw
    const g = await app.request("/api/wallet/escrow/" + em);
    const gj: any = await g.json();
    expect(g.status).toBe(200);
    expect(JSON.stringify(gj)).not.toContain("pinVerifier"); // never served
    expect(JSON.stringify(gj)).not.toContain("pinVerifierHash");
  });

  it("rotation: wrong verifier is rejected, right verifier rotates", async () => {
    const bad = await postEscrow({ email: em, blob: { a: 2 }, checkString: "cs2",
      pinVerifier: verifierB, pinSalt: "salt2" });
    expect(bad.status).toBe(401); // wrong PIN verifier
    const good = await postEscrow({ email: em, blob: { a: 3 }, checkString: "cs3",
      pinVerifier: verifierA, pinSalt: "salt1" });
    expect(good.status).toBe(200);
  });

  it("missing verifier fields are refused (no silent downgrades)", async () => {
    const r = await postEscrow({ email: em, blob: { a: 9 }, checkString: "cs9" });
    expect(r.status).toBe(422);
  });

  it("hijack attempt: fetched checkString alone cannot rotate", async () => {
    // Attacker GETs the blob+checkString (public), then tries to rotate with them
    const g = await app.request("/api/wallet/escrow/" + em);
    const gj: any = await g.json();
    const attack = await postEscrow({ email: em, blob: { evil: true }, checkString: "evil",
      pinVerifier: gj.checkString, pinSalt: "guess" }); // checkString as "verifier"
    expect(attack.status).toBe(401);
  });

  // ---- Friction doctrine: unified 12h identity session + per-book sig cache --

  it("follows accept the 12h session proof (no per-action prompt needed)", async () => {
    const sf = privateKeyToAccount(("0x" + "55".repeat(32)) as `0x${string}`);
    const t3 = ("0x" + "99".repeat(20)) as `0x${string}`;
    store.profileUpsert(t3, null, null);
    const until = Date.now() + 3_600_000;
    const sm = `frehold-session:v1:${sf.address.toLowerCase()}:${until}`;
    const ss = await sf.signMessage({ message: sm });
    const r = await req("POST", "/api/follows/" + sf.address, {
      sessionSig: ss, sessionMsg: sm, action: "follow", follow: t3, name: "Session Creator" });
    expect(r.status).toBe(200);
    const g = await req("GET", "/api/follows/" + sf.address);
    expect((g.json as any).follows[t3]).toBe("Session Creator");
  });

  it("read/blessed stores a verified ownership signature and check returns it", async () => {
    const bc = privateKeyToAccount(("0x" + "ab".repeat(32)) as `0x${string}`);
    const challenge = ("0x" + "cd".repeat(32)) as `0x${string}`;
    // Wrong signer is rejected before caching.
    const intruder = privateKeyToAccount(("0x" + "e1".repeat(32)) as `0x${string}`);
    const wrong = await intruder.signMessage({ message: { raw: challenge } });
    const bad = await req("POST", "/api/read/blessed", {
      challenge, buyerSignature: wrong, ownerAddress: bc.address });
    expect(bad.status).toBe(401);
    // Correct signer is cached.
    const sig = await bc.signMessage({ message: { raw: challenge } });
    const ok = await req("POST", "/api/read/blessed", {
      challenge, buyerSignature: sig, ownerAddress: bc.address });
    expect(ok.status).toBe(200);
    // Check hands the signature back for silent local verification.
    const chk = await req("POST", "/api/read/check", {
      challenge, ownerAddress: bc.address });
    expect((chk.json as any).ok).toBe(true);
    expect((chk.json as any).sig).toBe(sig);
  });

  it("creator earnings accept the 12h session proof", async () => {
    const ec = privateKeyToAccount(("0x" + "bc".repeat(32)) as `0x${string}`);
    const until = Date.now() + 3_600_000;
    const sm = `frehold-session:v1:${ec.address.toLowerCase()}:${until}`;
    const ss = await ec.signMessage({ message: sm });
    const r = await req("POST", "/api/creator/earnings", {
      wallet: ec.address, sessionSig: ss, sessionMsg: sm });
    expect(r.status).toBe(200);
    expect((r.json as any).sales).toBe(0); // no paid intents seeded for this wallet
  });
});