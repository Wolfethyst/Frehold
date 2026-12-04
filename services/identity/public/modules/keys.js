// Buyer X25519 keypair (invisible, localStorage) + export (the standing rule:
// key export ALWAYS available, prominently).
import { b64e, b64d, x25519 } from "./helpers.js";
import { state, setKeyPair } from "./state.js";
import { msg } from "./helpers.js";
import { keypairLocked, unlockLibrary } from "./lock.js"; // cycle: keys <-> lock handled via late import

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
// the X25519 decryption keypair (base64) and the full library receipts.
export function exportKeys() {
  const raw = localStorage.getItem("frehold.keypair");
  if (keypairLocked() || !raw) {
    msg("Your library is locked, or you have no keys yet. Unlock first, then export.");
    return;
  }
  const o = JSON.parse(raw);
  const pkg = {
    freholdExport: 1,
    note: "Keep this file safe. It\u2019s the key to your library. " +
      "Import it on any device (Account page) to restore your library.",
    keypair: { secret: o.secret, publicKey: o.publicKey },
    library: JSON.parse(localStorage.getItem("frehold.library") ?? "[]"),
    exportedAt: new Date().toISOString(),
  };
  const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "frehold-backup-" + new Date().toISOString().slice(0, 10) + ".json";
  a.click();
  msg("Backup exported. Store it somewhere safe; it can decrypt your library.");
}

export function importKeys(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = async () => {
      try {
        const pkg = JSON.parse(fr.result);
        if (pkg.freholdExport !== 1 || !pkg.keypair?.secret)
          throw new Error("Not a Frehold backup file.");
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
