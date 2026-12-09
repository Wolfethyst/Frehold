// Buying: fetch wrapped key + receipt for the buyer's X25519 public key.
import { msg, b64e, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet } from "./wallet.js?v={{BUILD_STAMP}}";
import { show, saveReceipt, downloadReceipt } from "./views.js?v={{BUILD_STAMP}}";
import { ensureKeyPair } from "./keys.js?v={{BUILD_STAMP}}";


// Stamp catalog metadata (mediaType, tracks) onto a receipt so the library
// and player can render the right thing without extra fetches.
async function stampMeta(receipt, titleId) {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    const t = cat.titles.find((x) => x.id === titleId);
    if (t) {
      receipt.title = t.title;
      receipt.mediaType = t.mediaType;
      if (t.tracks) receipt.tracks = t.tracks;
    }
  } catch { /* metadata is best-effort; the receipt works without it */ }
  return receipt;
}

export async function buy(titleId) {
  try {
    msg("Preparing your purchase…", true);
    await ensureKeyPair();
    const addr = await connectWallet();
    msg("Making your personal copy…", true);
    const r = await fetch(api("/api/purchase/" + titleId), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerPublicKeyBase64: b64e(state.keypair.publicKey), buyerAddress: addr }),
    });
    if (!r.ok) { msg("Purchase failed: " + (await r.text())); return; }
    const receipt = await stampMeta(await r.json(), titleId);
    receipt.titleId = titleId;
    saveReceipt(receipt);
    downloadReceipt(receipt);
    msg("Purchased. Your receipt is downloading, and it never expires.");
    show("library");
  } catch (e) { msg(e.message); }
}
