// Creator publish flow: sign ownership proof with the creator wallet, then
// upload to the identity service, which encrypts and stores permanently.
import { msg, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet, requestWithTimeout } from "./wallet.js?v={{BUILD_STAMP}}";
import { acquireSession } from "./followsync.js?v={{BUILD_STAMP}}";
import { ensureKeyPair } from "./keys.js?v={{BUILD_STAMP}}";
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


// ---- Creator master backup: download a sovereign encrypted copy ----------
// Wraps the current edition's content key for the creator's own x25519
// keypair (regenerates from the wallet anywhere), bundles it with the
// envelope, and downloads it as a .frehold-master.json file. Decryptable by
// the creator forever, independent of Frehold.
export async function backupOwn(titleId) {
  try {
    await ensureKeyPair();
    const addr = await connectWallet();
    const dayWin = Math.floor(Date.now() / 86_400_000);
    let vmsg = `frehold-view:v1:${titleId}:${dayWin}`;
    let sig = "";
    const sess = await acquireSession(addr);
    if (sess) { sig = sess.sig; vmsg = sess.msg; }
    else {
      msg("Confirm the signature in your wallet — approve the request if it doesn't appear here…", true);
      sig = await requestWithTimeout(state.provider, "personal_sign", [vmsg, addr], 60000,
        "confirmation");
    }
    msg("Preparing your master copy…", true);
    const r = await fetch(api("/api/creator/backup/" + encodeURIComponent(titleId)), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        publicKeyBase64: btoa(String.fromCharCode(...state.keypair.publicKey)),
        creatorAddress: addr, sig, msg: vmsg,
        sessionSig: sess?.sig, sessionMsg: sess?.msg }),
    });
    const j = await r.json();
    if (!r.ok) { msg("Backup failed: " + (j.error ?? r.status)); return; }
    const blob = new Blob([JSON.stringify(j, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = (j.title ?? titleId).replace(/\W+/g, "-").toLowerCase() + ".frehold-master.json";
    a.click();
    msg("Master copy downloaded. Keep it safe — your wallet can decrypt it anywhere, even without Frehold.");
  } catch (e) { msg("Backup failed: " + e.message); }
}
window.backupOwn = backupOwn;

// ---- Creator edition update: publish a new edition of an existing work ----
// Small prompt-based flow: pick a new file (+ optional note), sign the
// edition message, upload. Buyers keep old copies; they can claim the new
// edition free from their library.
export async function updateEditionUI(titleId) {
  const input = document.createElement("input");
  input.type = "file";
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    const note = prompt("A short note for buyers about this update (optional):", "") ?? "";
    try {
      const addr = await connectWallet();
      const dayWin = Math.floor(Date.now() / 86_400_000);
      const emsg = `frehold-edition:v1:${titleId}:${dayWin}`;
      let sig = "";
      const sess = await acquireSession(addr);
      const form = new FormData();
      form.append("file", file);
      form.append("creatorAddress", addr);
      form.append("note", note);
      if (sess) {
        form.append("sessionSig", sess.sig);
        form.append("sessionMsg", sess.msg);
        // signedActionGate accepts the session proof as the action credential
        form.append("creatorSig", sess.sig);
        form.append("sigMsg", sess.msg);
      } else {
        msg("Confirm the edition signature in your wallet — approve the request if it doesn't appear here…", true);
        sig = await requestWithTimeout(state.provider, "personal_sign", [emsg, addr], 60000,
          "confirmation");
        form.append("creatorSig", sig);
        form.append("sigMsg", emsg);
      }
      msg("Publishing new edition…", true);
      const r = await fetch(api("/api/creator/edition/" + encodeURIComponent(titleId)), {
        method: "POST", body: form });
      const j = await r.json();
      if (!r.ok) { msg("Update failed: " + (j.error ?? r.status)); return; }
      msg(`Edition ${j.edition} published. Existing buyers can update free from their library.`);
      renderDashboard();
    } catch (e) { msg("Update failed: " + e.message); }
  };
  input.click();
}
window.updateEditionUI = updateEditionUI;
