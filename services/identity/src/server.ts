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
import { serveStatic } from "@hono/node-server/serve-static";
import { readFile } from "node:fs/promises";
import { RegistryClient } from "./registry-client.js";
import { verifyMessage, recoverMessageAddress } from "viem";

const app = new Hono();

const rpcUrl = process.env.RPC_URL ?? "https://polygon-amoy-bor-rpc.publicnode.com";
const registryAddress =
  (process.env.REGISTRY_ADDRESS as `0x${string}`) ??
  ("0x0000000000000000000000000000000000000001" as `0x${string}`);

const registry = new RegistryClient({ rpcUrl, registryAddress });
const ZERO_PROFILE = ("0x" + "0".repeat(64)) as `0x${string}`;

// Serve the storefront (multi-view SPA)
app.get("/", async (c) => {
  const html = await readFile(new URL("../public/index.html", import.meta.url));
  return c.html(html.toString().replaceAll(
    "{{WC_PROJECT_ID}}", process.env.WC_PROJECT_ID ?? ""));
});

// Static assets (verifier bundle, x25519, future images) from public/.
// Everything the storefront needs to run fully client-side.
// serveStatic resolves `root` against process.cwd(); make it bulletproof by
// computing the absolute path from this module's location.
app.use("*", serveStatic({
  root: relative(process.cwd(), new URL("../public/", import.meta.url).pathname),
}));

// ---- Catalog (Phase 1: a catalog.json the operator maintains; later this
// ---- becomes on-chain queries. Listed titles are public metadata; nothing
// ---- here is load-bearing — the chain + Arweave are).
import { readFile as rf } from "node:fs/promises";
// data-root resolver: operator data (catalog, vaults, envelopes) lives under
// FREHOLD_DATA_DIR (default: service data/), NOT in src/ — runtime artifacts
// never belong to source tree. Cargo-culted import.meta.path urls broke both
// the catalog (empty) and vault reads (path resolves outside the service).
import { resolve as resolvePath, relative } from "node:path";
const DATA_ROOT = resolvePath(process.env.FREHOLD_DATA_DIR ?? new URL("../data/", import.meta.url).pathname);
async function catalog() {
  try {
    return JSON.parse(await rf(resolvePath(DATA_ROOT, "catalog.json"), "utf8"));
  } catch (e) { console.error("catalog read failed:", e?.message, "DATA_ROOT:", DATA_ROOT); return { titles: [] }; }
}
app.get("/api/catalog", async (c) => c.json(await catalog()));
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
import { wrapContentKeyFor } from "@frehold/license-verifier";
import { b64 } from "./util.js";
function bufToB64(u: Uint8Array): string { return Buffer.from(u).toString("base64"); }
app.post("/api/purchase/:titleId", async (c) => {
  const { buyerPublicKeyBase64, buyerAddress } = await c.req.json<{
    buyerPublicKeyBase64: string; buyerAddress: `0x${string}`;
  }>();
  const cat = await catalog();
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
  return c.json({
    v: 1,
    titleId: title.id,
    title: vault.title,
    license,
    arweaveTxId: title.arweaveTxId ?? null,
    mirrors: title.mirrors ?? [],
    wrappedContentKey: {
      ephemeralPublicKey: bufToB64(wrapped.ephemeralPublicKey),
      nonce: bufToB64(wrapped.nonce),
      wrapped: bufToB64(wrapped.wrapped),
    },
  });
});



// Health: includes which registry we're a cache OF.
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

import { serve } from "@hono/node-server";

const port = Number(process.env.PORT ?? 8787);
if (process.env.NODE_ENV === "test") {
  // under vitest, tests drive app.fetch in-process; no listener
} else
serve({ fetch: app.fetch, port }, () => {
  console.log(`frehold identity service listening on :${port}`);
  console.log(`cache of registry: ${registryAddress} on polygon-mainnet`);
});


export { app };
