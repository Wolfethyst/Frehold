// Theft protection: lockable library.
// The X25519 decryption keypair is sealed under a passphrase when locked.
// Local by design — no server involved, works offline, nothing phones home.
// Unlock = PBKDF2(passphrase) -> AES-GCM decrypt.
import { b64e, b64d, msg } from "./helpers.js?v={{BUILD_STAMP}}";
import { clearSessionProof } from "./state.js?v={{BUILD_STAMP}}";
import { show } from "./views.js?v={{BUILD_STAMP}}";

const LOCK_SALT_LEN = 16, LOCK_IV_LEN = 12;
async function pbkdf2Key(pass, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass),
    "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export const keypairLocked = () => !!localStorage.getItem("frehold.keypair.locked");

export async function lockLibrary() {
  const pass = prompt("Choose a passphrase to lock your library keys.\n" +
    "Anyone with this passphrase can unlock your library, so choose a real one.");
  if (!pass) return;
  const confirm_ = prompt("Confirm passphrase:");
  if (pass !== confirm_) { msg("Those passphrases didn't match, so nothing was locked."); return; }
  const raw = localStorage.getItem("frehold.keypair");
  if (!raw) { msg("No keypair to lock."); return; }
  const salt = crypto.getRandomValues(new Uint8Array(LOCK_SALT_LEN));
  const iv = crypto.getRandomValues(new Uint8Array(LOCK_IV_LEN));
  const key = await pbkdf2Key(pass, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key,
    new TextEncoder().encode(raw));
  localStorage.setItem("frehold.keypair.locked", JSON.stringify({
    salt: b64e(salt), iv: b64e(iv),
    ciphertext: b64e(new Uint8Array(ct)) }));
  localStorage.removeItem("frehold.keypair");
  clearSessionProof();
  msg("Library locked. You'll need the passphrase to read.");
  show("account");
}

export async function unlockLibrary() {
  const blob = JSON.parse(localStorage.getItem("frehold.keypair.locked"));
  if (!blob) { msg("No locked keypair found."); return; }
  const pass = prompt("Enter your passphrase to unlock:");
  if (!pass) return;
  try {
    const key = await pbkdf2Key(pass, b64d(blob.salt));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(blob.iv) },
      key, b64d(blob.ciphertext));
    localStorage.setItem("frehold.keypair", new TextDecoder().decode(pt));
    localStorage.removeItem("frehold.keypair.locked");
    const { ensureKeyPair } = await import("./keys.js?v={{BUILD_STAMP}}"); // late import avoids the cycle
    await ensureKeyPair();
    msg("Library unlocked.");
    show("account");
  } catch { msg("Wrong passphrase. Your library is still locked."); }
}
