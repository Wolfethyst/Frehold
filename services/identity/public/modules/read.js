// Reading: local ownership proof + decrypt. NO PHONE HOME, ever — verification
// happens in the buyer's browser against the receipt's license record.
import { msg, b64d, verifier, escapeHtml } from "./helpers.js";
import { state, sessionProofValid, saveSessionProof, SESSION_PROOF } from "./state.js";
import { connectWallet, requestWithTimeout } from "./wallet.js";
import { show } from "./views.js";
import { ensureKeyPair } from "./keys.js";

export async function read(idx) {
  const lib = JSON.parse(localStorage.getItem("frehold.library"));
  const receipt = lib[idx];
  const el = document.getElementById("view-library");
  try {
    await ensureKeyPair();
    msg("Getting your copy…", true);
    const tid = receipt.titleId ?? receipt.title;
    const envJson = await (await fetch("/api/envelope/" + encodeURIComponent(tid))).json();
    const addr = await connectWallet();
    const V = await verifier();
    const challenge = V.ownershipChallenge(receipt.license);
    // challenge is ALREADY the 0x-hex payload to sign — pass through unchanged.
    // (Double-encoding here signs the hex string's characters; verification
    // correctly rejects that. Regression from the SIWE hex-fix era.)
    if (!state.provider) { connectWallet(); throw new Error("Sign in to open your library."); }
    let sig;
    if (sessionProofValid(addr)) {
      sig = SESSION_PROOF.sig; // verified this session already — no re-prompt
    } else {
      msg("Quick security check: one confirmation unlocks your whole library for this session…", true);
      sig = await requestWithTimeout(state.provider, "personal_sign", [challenge, addr], 60000,
        "confirmation");
      saveSessionProof({ wallet: addr, sig, ts: Date.now() });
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
    // Media-aware rendering: music plays, video plays, everything else reads.
    const kind = receipt.mediaType ?? "book";
    if (kind === "music" || kind === "video") {
      const mime = kind === "music" ? "audio/mpeg" : "video/mp4";
      const url = URL.createObjectURL(new Blob([plaintext], { type: mime }));
      el.innerHTML = `<div class="readerwrap">
        <div class="readertop"><h1 style="margin:0">${escapeHtml(receipt.title)}</h1>
          <button class="ghost" onclick="window.renderLibraryAsync()">← Library</button></div>
        ${kind === "music"
          ? `<div class="player card-look">
              <div class="player-art serif">${escapeHtml((receipt.title ?? "?").charAt(0))}</div>
              ${receipt.tracks?.length ? `<div class="tracklist player-tracks">${receipt.tracks.map((tr, i) =>
                `<div class="trow" data-i="${i}"><span class="tnum">${i + 1}</span>
                 <span class="tname">${escapeHtml(tr.name)}</span></div>`).join("")}</div>` : ""}
              <audio controls autoplay src="${url}" style="width:100%"></audio>
              <p class="hint" style="margin-top:.6rem">Playing your permanent copy. This works offline,
              and nobody can switch it off.</p>
            </div>`
          : `<div class="player card-look">
              <video controls autoplay src="${url}" style="width:100%;border-radius:8px;background:#000"></video>
              <p class="hint" style="margin-top:.6rem">Playing your permanent copy. This works offline,
              and nobody can switch it off.</p>
            </div>`}
      </div>`;
    } else {
      el.innerHTML = `<div class="readerwrap">
        <div class="readertop"><h1 style="margin:0">${escapeHtml(receipt.title)}</h1>
          <button class="ghost" onclick="window.renderLibraryAsync()">← Library</button></div>
        <div class="reader">${escapeHtml(new TextDecoder().decode(plaintext))}</div>
      </div>`;
    }
    msg("");
  } catch (e) { msg("Could not read: " + e.message); }
}

export const renderLibraryAsync = () => show("library");
