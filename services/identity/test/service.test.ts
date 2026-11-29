import { describe, it, expect } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { generateSiweMessage } from "./helpers.js";

const app = (await import("../src/server.js")).default;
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
    expect(json.chain).toBe("polygon-amoy");
  });

  it("valid SIWE signature verifies", async () => {
    const message = generateSiweMessage({
      address: account.address,
      domain: "localhost",
      chainId: 80002,
    });
    const signature = await account.signMessage({ message });
    const { status, json } = await req("POST", "/auth/siwe/verify", { message, signature });
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.wallet.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it("tampered SIWE signature is rejected", async () => {
    const message = generateSiweMessage({
      address: account.address,
      domain: "localhost",
      chainId: 80002,
    });
    const signature = await account.signMessage({ message: message + " tampered" });
    const { status } = await req("POST", "/auth/siwe/verify", { message, signature });
    expect(status).toBe(401);
  });
});
