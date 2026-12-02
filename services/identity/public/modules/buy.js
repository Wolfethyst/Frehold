// Buying: fetch wrapped key + receipt for the buyer's X25519 public key.
import { msg, b64e } from "./helpers.js";
import { state } from "./state.js";
import { connectWallet } from "./wallet.js";
import { show, saveReceipt, downloadReceipt } from "./views.js";
import { ensureKeyPair } from "./keys.js";

export async function buy(titleId) {
  try {
    msg("Preparing your key…", true);
    await ensureKeyPair();
    const addr = await connectWallet();
    msg("Wrapping your copy to " + addr.slice(0, 10) + "…", true);
    const r = await fetch("/api/purchase/" + titleId, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerPublicKeyBase64: b64e(state.keypair.publicKey), buyerAddress: addr }),
    });
    if (!r.ok) { msg("Purchase failed: " + (await r.text())); return; }
    const receipt = await r.json();
    receipt.titleId = titleId;
    saveReceipt(receipt);
    downloadReceipt(receipt);
    msg("Purchased ✓ — receipt downloaded. It never expires.");
    show("library");
  } catch (e) { msg(e.message); }
}
