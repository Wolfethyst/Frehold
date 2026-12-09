// Creator publish flow: sign ownership proof with the creator wallet, then
// upload to the identity service, which encrypts and stores permanently.
import { msg, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet, requestWithTimeout } from "./wallet.js?v={{BUILD_STAMP}}";
import { acquireSession } from "./followsync.js?v={{BUILD_STAMP}}";
import { renderDashboard } from "./views.js?v={{BUILD_STAMP}}";

export async function publishTitle() {
  const statusEl = document.getElementById("pub-status");
  const say = (m) => statusEl.textContent = m;
  try {
    // If the creator refined the text in the preview editor, publish THAT version.
let file = window.PENDING_FILE;
if (window.PREVIEW_TEXT_OVERRIDE) {
  file = new File([window.PREVIEW_TEXT_OVERRIDE], window.PENDING_FILE?.name ?? "manuscript.md",
    { type: window.PENDING_FILE?.type || "text/markdown" });
}
    const title = document.getElementById("pub-title").value.trim();
    const blurb = document.getElementById("pub-blurb").value.trim();
    const priceUsd = parseFloat(document.getElementById("pub-price").value || "0");
    const mediaType = document.getElementById("pub-media")?.value ?? "book";
    if (!file) return say("Choose a file first.");
    if (!title) return say("Give it a title.");
    if (!state.provider) { connectWallet(); return say("Sign in first."); }
    say("Hashing your file…");
    const buf = new Uint8Array(await file.arrayBuffer());
    const digestBuf = await crypto.subtle.digest("SHA-256", buf);
    const digest = [...new Uint8Array(digestBuf)].map(b=>b.toString(16).padStart(2,"0")).join("");
    say("Confirming it\u2019s really you…");
    // Session proof first: one half-day signature covers publishes. Declined
    // or missing -> fall back to the per-file content-hash signature.
    const sess = await acquireSession(state.walletAddr);
    let sig = "";
    if (!sess) {
      const toSign = "0x" + digest; // sign(sha256(file))
      sig = await requestWithTimeout(state.provider, "personal_sign", [toSign, state.walletAddr], 60000,
        "confirmation");
    }
    say("Encrypting & uploading…");
    const form = new FormData();
    form.append("file", new Blob([buf]), file.name);
    form.append("title", title);
    form.append("blurb", blurb);
    form.append("priceUsd", String(priceUsd));
    form.append("mediaType", mediaType);
    form.append("creatorAddress", state.walletAddr);
    // Payout address for sales revenue (defaults to this wallet; creators
    // can point it at any address — per the money-never-pools doctrine).
    const payoutInput = document.getElementById("pub-payout");
    const payout = (payoutInput && payoutInput.value.trim()) || state.walletAddr;
    form.append("payoutAddress", payout);
    const royaltyEl = document.getElementById("pub-royalty");
    if (royaltyEl) form.append("resaleRoyaltyPct", royaltyEl.value);
    if (mediaType === "music") {
      const tr = document.getElementById("pub-tracks");
      if (tr && tr.value.trim()) form.append("tracks", tr.value.trim());
    }
    if (window.PENDING_COVER) form.append("cover", window.PENDING_COVER);
    form.append("creatorSig", sig);
    if (sess) { form.append("sessionSig", sess.sig); form.append("sessionMsg", sess.msg); }
    const r = await fetch(api("/api/creator/upload"), { method: "POST", body: form });
    const j = await r.json();
    if (!r.ok) {
      if (j.needProfile) {
        say("");
        msg(j.error);
        window.show("dashboard");
        setTimeout(() => {
          const tab = document.querySelector('[data-tab="identity"]');
          if (tab) tab.click();
          const input = document.getElementById("prof-name");
          if (input) input.focus();
        }, 200);
      } else return say("Publish failed: " + (j.error ?? r.status));
      return;
    }
    say("");
    if (j.storageMode === "arweave") {
      msg(`Published. "${title}" is live and permanent (Arweave ${j.arweaveTx.slice(0, 10)}…).`);
    } else {
      msg(`Published. "${title}" is live on the store (permanent storage uploads once ArDrive is configured).`);
    }
    renderDashboard();
  } catch (e) { say("Failed: " + (e.message ?? e)); }
}
