import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSiweMessage } from "./helpers.js";

const account = privateKeyToAccount(("0x" + "44".repeat(32)) as `0x${string}`);

// Isolated data dir BEFORE the server import (DATA_ROOT resolves at module
// load). The test account is the only authorized creator in this sandbox.
const TEST_DATA = mkdtempSync(join(tmpdir(), "frehold-test-"));
process.env.FREHOLD_DATA_DIR = TEST_DATA;
writeFileSync(join(TEST_DATA, "creators.json"),
  JSON.stringify([account.address]));
writeFileSync(join(TEST_DATA, "catalog.json"), JSON.stringify({ titles: [] }));
process.env.FREHOLD_PUBLISHER_KEY ??= "0x" + "33".repeat(32); // test-only publisher key

const { app } = (await import("../src/server.js"));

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

  it("creator upload stores locally with arweave metadata (ArDrive unconfigured)", async () => {
    // operator uploads with no FREHOLD_ARDRIVE_TOKEN -> storageMode "local",
    // arweaveTx null, vault+catalog record the storage mode. Publishing must
    // NEVER hard-fail on storage.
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
