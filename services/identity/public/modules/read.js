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
    msg("Fetching your copy…", true);
    const tid = receipt.titleId ?? receipt.title;
    const envJson = await (await fetch("/api/envelope/" + encodeURIComponent(tid))).json();
    const addr = await connectWallet();
    const V = await verifier();
    const challenge = V.ownershipChallenge(receipt.license);
    // challenge is ALREADY the 0x-hex payload to sign — pass through unchanged.
    // (Double-encoding here signs the hex string's characters; verification
    // correctly rejects that. Regression from the SIWE hex-fix era.)
    if (!state.provider) { connectWallet(); throw new Error("Connect a wallet to prove ownership."); }
    let sig;
    if (sessionProofValid(addr)) {
      sig = SESSION_PROOF.sig; // verified this session already — no re-prompt
    } else {
      msg("Proving ownership — one signature unlocks your whole library this session…", true);
      sig = await requestWithTimeout(state.provider, "personal_sign", [challenge, addr], 60000,
        "signature");
      saveSessionProof({ wallet: addr, sig, ts: Date.now() });
    }
    msg("Signature verified — decrypting locally…", true);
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
    el.innerHTML = `<div class="readerwrap">
      <div class="readertop"><h1 style="margin:0">${escapeHtml(receipt.title)}</h1>
        <button class="ghost" onclick="window.renderLibraryAsync()">← Library</button></div>
      <div class="reader">${escapeHtml(new TextDecoder().decode(plaintext))}</div>
    </div>`;
    msg("");
  } catch (e) { msg("Could not read: " + e.message); }
}

export const renderLibraryAsync = () => show("library");
