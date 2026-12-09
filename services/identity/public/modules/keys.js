// Buyer X25519 keypair (invisible, localStorage) + export (the standing rule:
// key export ALWAYS available, prominently).
import { b64e, b64d, x25519 } from "./helpers.js?v={{BUILD_STAMP}}";
import { state, setKeyPair } from "./state.js?v={{BUILD_STAMP}}";
import { msg } from "./helpers.js?v={{BUILD_STAMP}}";
import { keypairLocked, unlockLibrary } from "./lock.js?v={{BUILD_STAMP}}"; // cycle: keys <-> lock handled via late import

// Wallet-derived library keys: when a wallet is connected and this browser
// has no local keypair, derive the x25519 content keypair from ONE wallet
// signature instead of random bytes. Same wallet => same keys on any device:
// lose your laptop, sign in anywhere, your library regenerates. Random
// keypairs (legacy + export privacy) always take precedence if present.
export async function deriveKeypairFromWallet() {
  const { state } = await import("./state.js?v={{BUILD_STAMP}}");
  if (!state.provider || !state.walletAddr)
    throw new Error("Connect your wallet to restore your library keys.");
  const message = "Frehold library key derivation v1\n"
    + "This signature regenerates your purchase decryption keys.\n"
    + "It cannot move funds or approve payments.\n"
    + "Account: " + state.walletAddr.toLowerCase();
  const sig = await state.provider.request({
    method: "personal_sign", params: [message, state.walletAddr] });
  // SHA-256(signature) -> 32-byte x25519 secret.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(sig)));
  const x = await x25519();
  const publicKey = x.getPublicKey(digest);
  const kp = { secret: digest, publicKey };
  setKeyPair(kp);
  localStorage.setItem("frehold.keypair", JSON.stringify({
    secret: b64e(digest), publicKey: b64e(publicKey), derived: true }));
  return kp;
}

export async function ensureKeyPair() {
  const raw = localStorage.getItem("frehold.keypair");
  if (raw) {
    const o = JSON.parse(raw);
    const kp = { secret: b64d(o.secret), publicKey: b64d(o.publicKey) };
    setKeyPair(kp);
    return kp;
  }
  if (keypairLocked())
    throw new Error("Your library is locked. Unlock it from the Account page to read or buy.");
  // Wallet connected? Derive instead of random — this is the recovery story.
  try {
    const { state } = await import("./state.js?v={{BUILD_STAMP}}");
    if (state.provider && state.walletAddr) return await deriveKeypairFromWallet();
  } catch (e) { if (/reject|denied/i.test(String(e?.message ?? e))) throw e; /* fall through to random */ }
  const secret = new Uint8Array(32); crypto.getRandomValues(secret);
  const x = await x25519();
  const publicKey = x.getPublicKey(secret);
  const kp = { secret, publicKey };
  setKeyPair(kp);
  localStorage.setItem("frehold.keypair",
    JSON.stringify({ secret: b64e(secret), publicKey: b64e(publicKey) }));
  return kp;
}

// Export EVERYTHING needed to recover purchases on a new device:
// the X25519 decryption keypair and the full library receipts, encrypted
// with a passphrase (AES-GCM). The exported file is safe to store on a
// USB stick: without the passphrase it\u2019s noise.
export function exportKeys() {
  const raw = localStorage.getItem("frehold.keypair");
  if (keypairLocked() || !raw) {
    msg("Your library is locked, or you have no keys yet. Unlock first, then export.");
    return;
  }
  const pass = prompt("Choose a passphrase for this backup. Anyone with the file AND the passphrase can read your library, so pick a real one.");
  if (!pass) return;
  const confirm_ = prompt("Repeat the passphrase to confirm:");
  if (pass !== confirm_) { msg("Those passphrases didn\u2019t match. Nothing was exported."); return; }

  const o = JSON.parse(raw);
  const pkg = {
    freholdExport: 2,
    note: "Encrypted Frehold backup. Import it on any device (Account page) with the same passphrase to restore your library.",
    keypair: { secret: o.secret, publicKey: o.publicKey },
    library: JSON.parse(localStorage.getItem("frehold.library") ?? "[]"),
    exportedAt: new Date().toISOString(),
  };

  (async () => {
    try {
      // Derive key: PBKDF2(100k iterations, SHA-256) -> AES-GCM
      const enc = new TextEncoder();
      const baseKey = await crypto.subtle.importKey(
        "raw", enc.encode(pass), "PBKDF2", false, ["deriveKey"]);
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const aesKey = await crypto.subtle.deriveKey(
        { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
        baseKey, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
      const plaintext = enc.encode(JSON.stringify(pkg));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plaintext);
      const outFile = {
        freholdExportEncrypted: 2,
        salt: b64e(salt), iv: b64e(iv), ciphertext: b64e(new Uint8Array(ct)),
        exportedAt: pkg.exportedAt,
      };
      const blob = new Blob([JSON.stringify(outFile)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "frehold-backup-" + new Date().toISOString().slice(0, 10) + ".json";
      a.click();
      msg("Backup exported, encrypted with your passphrase. Store it somewhere safe.");
    } catch (e) { msg("Export failed: " + (e.message ?? e)); }
  })();
}

export function importKeys(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = async () => {
      try {
        let pkg = JSON.parse(fr.result);
        // v2: encrypted backup (salt/iv/ciphertext) — decrypt with passphrase.
        if (pkg.freholdExportEncrypted === 2) {
          const pass = prompt("Enter the passphrase for this backup:");
          if (!pass) return reject(new Error("cancelled"));
          const baseKey = await crypto.subtle.importKey(
            "raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
          const aesKey = await crypto.subtle.deriveKey(
            { name: "PBKDF2", salt: b64d(pkg.salt), iterations: 100000, hash: "SHA-256" },
            baseKey, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
          let pt;
          try {
            pt = await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: b64d(pkg.iv) }, aesKey, b64d(pkg.ciphertext));
          } catch { return reject(new Error("Wrong passphrase for this backup.")); }
          pkg = JSON.parse(new TextDecoder().decode(pt));
          if (pkg.freholdExport !== 2 || !pkg.keypair?.secret)
            throw new Error("Decrypted file is not a valid Frehold backup.");
        } else if (pkg.freholdExport !== 1 || !pkg.keypair?.secret) {
          throw new Error("Not a Frehold backup file."); 
        }
        if (localStorage.getItem("frehold.keypair") &&
            localStorage.getItem("frehold.keypair") !==
              JSON.stringify({ secret: pkg.keypair.secret, publicKey: pkg.keypair.publicKey })) {
          if (!confirm("This device already has a keypair. Importing replaces it. " +
              "titles bought with the old key will become unreadable here unless you kept its backup. Continue?"))
            return reject(new Error("cancelled"));
        }
        if (keypairLocked()) {
          alert("Your library is locked. Unlock it before importing.");
          return reject(new Error("locked"));
        }
        localStorage.setItem("frehold.keypair",
          JSON.stringify({ secret: pkg.keypair.secret, publicKey: pkg.keypair.publicKey }));
        if (Array.isArray(pkg.library) && pkg.library.length) {
          const existing = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
          for (const r of pkg.library)
            if (!existing.some((e) => JSON.stringify(e) === JSON.stringify(r))) existing.push(r);
          localStorage.setItem("frehold.library", JSON.stringify(existing));
        }
        await ensureKeyPair();
        msg("Backup imported. Your library is restored on this device.");
        resolve(true);
      } catch (e) { reject(e); }
    };
    fr.onerror = () => reject(fr.error);
    fr.readAsText(file);
  });
}
