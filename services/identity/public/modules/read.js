// Reading: local ownership proof + decrypt. NO PHONE HOME, ever — verification
// happens in the buyer's browser against the receipt's license record.
import { msg, b64d, verifier, escapeHtml, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { state, sessionProofValid, saveSessionProof, SESSION_PROOF } from "./state.js?v={{BUILD_STAMP}}";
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

export const renderLibraryAsync = () => show("library");
