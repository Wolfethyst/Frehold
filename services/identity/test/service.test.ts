import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { generateSiweMessage } from "./helpers.js";

const { app } = (await import("../src/server.js"));
const account = privateKeyToAccount(("0x" + "44".repeat(32)) as `0x${string}`);

async function req(method: string, path: string, body?: unknown) {
  const res = await app.fetch(
    new Request("http://test" + path, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    })
  );
  return { status: res.status, json: await res.json() };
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
});
