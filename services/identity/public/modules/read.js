// Reading: local ownership proof + decrypt. NO PHONE HOME, ever — verification
// happens in the buyer's browser against the receipt's license record.
import { msg, b64d, verifier, escapeHtml, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { acquireSession } from "./followsync.js?v={{BUILD_STAMP}}";
import { state, ensureIdentitySession, sessionProofValid, saveSessionProof, SESSION_PROOF } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet, requestWithTimeout } from "./wallet.js?v={{BUILD_STAMP}}";
import { show } from "./views.js?v={{BUILD_STAMP}}";
import { ensureKeyPair } from "./keys.js?v={{BUILD_STAMP}}";
import { openMediaPlayer, openReader } from "./player.js?v={{BUILD_STAMP}}";

export async function read(idx) {
  const lib = JSON.parse(localStorage.getItem("frehold.library"));
  const receipt = lib[idx];
  const el = document.getElementById("view-library");
  try {
    await ensureKeyPair();
    msg("Getting your copy…", true);
    const tid = receipt.titleId ?? receipt.title;
    const envJson = await (await fetch(api("/api/envelope/" + encodeURIComponent(tid)))).json();
    const addr = await connectWallet();
    const V = await verifier();
    const challenge = V.ownershipChallenge(receipt.license);
    // challenge is ALREADY the 0x-hex payload to sign — pass through unchanged.
    // (Double-encoding here signs the hex string's characters; verification
    // correctly rejects that. Regression from the SIWE hex-fix era.)
    if (!state.provider) { connectWallet(); throw new Error("Sign in to open your library."); }
    // Signing-cache doctrine: the ownership challenge is deterministic and
    // signing proves possession (it authorizes nothing), so ONE signature per
    // book EVER. Lookup order: local cache -> server blessing cache (returns
    // the stored signature) -> prompt once, then cache everywhere.
    const sigCacheKey = challenge.toLowerCase();
    let sigStore = {};
    try { sigStore = JSON.parse(localStorage.getItem("frehold.booksigs") ?? "{}"); } catch {}
    let sig = sigStore[sigCacheKey] ?? null;
    if (!sig) {
      try {
        const chk = await (await fetch(api("/api/read/check"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ challenge, ownerAddress: addr }) })).json();
        if (chk.ok && chk.sig) sig = chk.sig; // silent restore (new device, cleared cache)
      } catch { /* server unreachable -> prompt below */ }
    }
    if (!sig) {
      msg("One-time activation: confirm in your wallet to open this title (you won't be asked again for it)…", true);
      sig = await requestWithTimeout(state.provider, "personal_sign", [challenge, addr], 60000,
        "confirmation");
      // Cache locally + register server-side blessing so future opens —
      // including on other devices — never prompt again for this title.
      try { sigStore[sigCacheKey] = sig; localStorage.setItem("frehold.booksigs", JSON.stringify(sigStore)); } catch {}
      try {
        await fetch(api("/api/read/blessed"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ challenge, buyerSignature: sig, ownerAddress: addr }) });
      } catch { /* offline: still open; blessing retries next successful open */ }
    }
    msg("Verified. Opening your copy…", true);
    const plaintext = await V.verifyAndDecrypt({
      license: receipt.license, buyerSignature: sig, decryptionSecret: state.keypair.secret,
      wrappedContentKey: {
        ephemeralPublicKey: b64d(receipt.wrappedContentKey.ephemeralPublicKey),
        nonce: b64d(receipt.wrappedContentKey.nonce),
        wrapped: b64d(receipt.wrappedContentKey.wrapped) },
      envelope: {
        nonce: b64d(envJson.nonce), salt: b64d(envJson.salt),
        ciphertext: b64d(envJson.ciphertext) },
    });
    // Media-aware rendering: full players live in ./player.js
    const kind = receipt.mediaType ?? "book";
    if (kind === "music" || kind === "video") {
      await openMediaPlayer(el, receipt, plaintext);
    } else {
      await openReader(el, receipt, plaintext);
    }
    msg("");
  } catch (e) { msg("Could not read: " + e.message); }
}


// ---- Creator self-view: open your own published work without buying it ----
// Creatorship is proven by a wallet signature over frehold-view:v1:<id>:<day>;
// the server wraps the content key for OUR keypair, and the same reader/player
// used by buyers renders the result. Mints nothing; adds no library entry.
export async function viewOwn(titleId) {
  const el = document.getElementById("view-library");
  try {
    await ensureKeyPair();
    const addr = await connectWallet();
    // Signed in recently? The cached session proof covers creator actions —
    // viewing your own work shouldn't demand a fresh signature every day.
    let sig, vmsg;
    // Unified identity session (12h, shared with the buyer library path).
    const sess = await acquireSession(addr);
    if (sess) {
      sig = sess.sig; vmsg = sess.msg;
    } else {
      // Cold-session fallback: the server requires the TITLE-ID in the message
      // (frehold-view:v1:<titleId>:<day> — a per-work proof). An earlier draft
      // signed "all" here and the route 422'd every cold open with "bad view
      // message", invisible to the user after the 5s toast died. Title-bound
      // it is; the session-proof path remains the "no re-sign every day" door.
      msg("One quick confirmation opens this work (check the Tangem app if prompted)…", true);
      const dayWin = Math.floor(Date.now() / 86_400_000);
      vmsg = `frehold-view:v1:${titleId}:${dayWin}`;
      sig = await requestWithTimeout(state.provider, "personal_sign", [vmsg, addr], 60000,
        "confirmation");
    }
    msg("Fetching your copy…", true);
    const r = await fetch(api("/api/creator/view/" + encodeURIComponent(titleId)), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        publicKeyBase64: btoa(String.fromCharCode(...state.keypair.publicKey)),
        creatorAddress: addr, sig, msg: vmsg }),
    });
    const j = await r.json();
    if (!r.ok) { msg("Could not open: " + (j.error ?? r.status)); return; }
    const V = await verifier();
    // Creator path: no buyer signature exists — decrypt directly with our
    // keypair, then check the plaintext against the license's content hash.
    const plaintext = await V.decryptContentKey(state.keypair.secret, {
      ephemeralPublicKey: b64d(j.wrappedContentKey.ephemeralPublicKey),
      nonce: b64d(j.wrappedContentKey.nonce),
      wrapped: b64d(j.wrappedContentKey.wrapped) }, {
      nonce: b64d(j.envelope.nonce), salt: b64d(j.envelope.salt),
      ciphertext: b64d(j.envelope.ciphertext) });
    if (!await V.verifyIntegrity(plaintext, j.license))
      throw new Error("integrity check failed — envelope does not match this work");
    msg("Verified. Opening…", true);
    // BUGFIX (creator View button): the dashboard's View button renders the
    // reader into #view-library — but we're standing in the DASHBOARD view,
    // so the freshly-rendered reader sat inside a hidden section and the
    // click looked dead. Switch to the library view BEFORE rendering, exactly
    // what the buy path's surroundings guarantee implicitly.
    show("library");
    const receipt = { titleId: j.titleId, title: j.title, mediaType: j.mediaType, license: j.license };
    if ((j.mediaType ?? "book") === "music" || j.mediaType === "video") {
      await openMediaPlayer(el, receipt, plaintext);
    } else {
      await openReader(el, receipt, plaintext);
    }
    msg("");
  } catch (e) { msg("Could not open: " + e.message); }
}
window.viewOwn = viewOwn;


// ---- Buyer edition claim: get the current edition of a work you own, free --
// Presents the old receipt (publisher-signed license, owner = you) + a wallet
// signature over frehold-claim:v1:<id>:<day>. Server re-wraps the CURRENT
// edition's content key for this keypair; the old receipt is replaced.
export async function claimEdition(idx) {
  const lib = JSON.parse(localStorage.getItem("frehold.library"));
  const receipt = lib[idx];
  try {
    await ensureKeyPair();
    const addr = await connectWallet();
    // Friction doctrine: claiming a free update rides the 12h identity
    // session when alive; per-action signature only as fallback.
    const dayWin = Math.floor(Date.now() / 86_400_000);
    const cmsg = `frehold-claim:v1:${receipt.titleId ?? receipt.title}:${dayWin}`;
    const sess = await acquireSession(addr);
    let sig = "", payloadMsg = cmsg;
    if (!sess) {
      msg("Updating your copy — confirm the signature in your wallet (check the Tangem app if prompted)…", true);
      sig = await requestWithTimeout(state.provider, "personal_sign", [cmsg, addr], 60000,
        "confirmation");
    }
    const r = await fetch(api("/api/claim/" + encodeURIComponent(receipt.titleId ?? receipt.title)), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(sess
        ? { publicKeyBase64: btoa(String.fromCharCode(...state.keypair.publicKey)),
            buyerAddress: addr, sessionSig: sess.sig, sessionMsg: sess.msg, license: receipt.license }
        : { publicKeyBase64: btoa(String.fromCharCode(...state.keypair.publicKey)),
            buyerAddress: addr, sig, msg: payloadMsg, license: receipt.license }),
    });
    const j = await r.json();
    if (!r.ok) { msg("Could not update: " + (j.error ?? r.status)); return; }
    // Replace the old receipt in place with the new edition's.
    lib[idx] = {
      titleId: j.titleId, title: j.title, mediaType: j.mediaType, edition: j.edition,
      license: j.license, arweaveTxId: receipt.arweaveTxId,
      wrappedContentKey: j.wrappedContentKey,
    };
    localStorage.setItem("frehold.library", JSON.stringify(lib));
    // Un-hide the row if it was hidden (the update resolves the reason).
    const hidden = JSON.parse(localStorage.getItem("frehold.hiddenOldEditions") ?? "[]");
    const h2 = hidden.filter((x) => x !== idx);
    localStorage.setItem("frehold.hiddenOldEditions", JSON.stringify(h2));
    msg("Updated to edition " + j.edition + ". Yours forever, as always.");
    show("library");
  } catch (e) { msg("Could not update: " + e.message); }
}
window.claimEdition = claimEdition;

// Hide an old-edition row (per-row tidy-up; Update un-hides automatically).
window.hideOldEdition = (idx) => {
  const hidden = JSON.parse(localStorage.getItem("frehold.hiddenOldEditions") ?? "[]");
  if (!hidden.includes(idx)) hidden.push(idx);
  localStorage.setItem("frehold.hiddenOldEditions", JSON.stringify(hidden));
  renderLibraryAsync();
};

export const renderLibraryAsync = () => show("library");
