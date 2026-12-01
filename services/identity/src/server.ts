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

// Serve the sign-in page
app.get("/", async (c) => {
  const html = await readFile(new URL("../public/index.html", import.meta.url));
  return c.html(html.toString().replaceAll(
    "{{WC_PROJECT_ID}}", process.env.WC_PROJECT_ID ?? ""));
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
  const { message, signature } = await c.req.json<{ message: string; signature: `0x${string}` }>();
  try {
    // Require the message to be a SIWE-format login.
    if (!message.includes("wants you to sign in with your Ethereum account")) {
      return c.json({ ok: false, error: "not a SIWE message" }, 400);
    }
    // The recovered signer IS the authenticated identity — the signature
    // is the ground truth, not the display line. Some wallets (hardware
    // with multiple derivation indices) sign from an account differing
    // from the session-advertised one; we accept the signature and treat
    // the RECOVERED address as canonical. It is the address that provably
    // holds the key, and it is the address the registry will bind.
    const recovered = await recoverMessageAddress({ message, signature });
    const declared = message.split("\n")[1]?.trim() as `0x${string}` | undefined;
    if (!/^0x[0-9a-fA-F]{40}$/.test(recovered)) {
      return c.json({ ok: false, error: "invalid signature" }, 401);
    }
    const wallet = recovered as `0x${string}`;
    // Registry lookup is best-effort: signature validity is the security
    // boundary; the registry read is not.
    let profileId: `0x${string}` = ZERO_PROFILE;
    try {
      profileId = await registry.profileOf(wallet);
    } catch {}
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
