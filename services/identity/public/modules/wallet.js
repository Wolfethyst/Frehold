// Wallet: AGNOSTIC by design (EIP-6963 injected + WalletConnect + invisible).
// Any EIP-1193 provider plugs in; the storefront never requires a wallet brand.
import { msg, escapeHtml, b64e, b64d, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { state, setWallet, setInvisible } from "./state.js?v={{BUILD_STAMP}}";
import { show } from "./views.js?v={{BUILD_STAMP}}";

const announced = new Map();
window.addEventListener("eip6963:announceProvider", (e) =>
  announced.set(e.detail.info.uuid, e.detail));
window.dispatchEvent(new Event("eip6963:requestProvider"));

export function markConnected(addr) {
  import("./funds.js?v={{BUILD_STAMP}}").then(({ refreshFundsPill, openTopUpModal }) => {
    refreshFundsPill(addr);
    const pill = document.getElementById("funds-pill");
    if (pill) pill.onclick = () => { if (state.walletAddr) openTopUpModal({}); };
  }).catch(() => {});
  setWallet(state.provider, addr);
  const btn = document.getElementById("btn-connect");
  btn.classList.add("connected");
  // Storefront posture: show the pen name when one exists; address as fallback.
  refreshHeaderIdentity(addr);
  closeWalletModal();
}

// Top-right identity: pen name if the creator set one (fetch + cache), else
// the truncated address. Refreshed on sign-in and after profile saves.
const PEN_CACHE = "__frehold_pen_cache";
export async function refreshHeaderIdentity(addr) {
  const btn = document.getElementById("btn-connect");
  if (!btn || !addr) return;
  // Signed-in pill = identity button: goes to your Dashboard, not the wallet modal.
  btn.onclick = () => { show("dashboard"); };
  btn.title = "Go to your dashboard";
  btn.textContent = "…"; // replaced by name below; never the address
  try {
    let name = null;
    const cached = JSON.parse(sessionStorage.getItem(PEN_CACHE) ?? "null");
    if (cached && cached.addr === addr.toLowerCase() && Date.now() - cached.ts < 60000) name = cached.name;
    else {
      const r = await fetch(api("/api/creator/titles/" + addr));
      if (r.ok) {
        const j = await r.json();
        name = j.name ?? null;
        sessionStorage.setItem(PEN_CACHE, JSON.stringify({ addr: addr.toLowerCase(), name, ts: Date.now() }));
      }
    }
    btn.textContent = name ?? "You";
  } catch { btn.textContent = "You"; }
}
export function openWalletModal() {
  if (state.walletAddr) { show("account"); return; }
  const list = document.getElementById("wallet-list");
  const opts = [...announced.values()];
  list.innerHTML = opts.length ? "" :
    `<p class="hint" style="margin-bottom:.6rem">No compatible browser extensions found.<br>
      Extensions for other networks (Arweave, Solana, etc.) can\u2019t be used here.</p>`;
  opts.forEach(({ info, provider }) => {
    const b = document.createElement("button");
    b.className = "wopt";
    b.innerHTML = `${info.icon
        ? `<img src="${info.icon}" alt="">` : `<div class="fallback-icon">${info.name[0]}</div>`}
      <div>${escapeHtml(info.name)}<small>browser extension</small></div>`;
    b.onclick = () => connectInjected(provider);
    list.appendChild(b);
  });
  document.getElementById("wallet-modal").classList.add("open");
}
export function closeWalletModal() {
  document.getElementById("wallet-modal").classList.remove("open");
}
export async function connectInjected(provider) {
  const accts = await provider.request({ method: "eth_requestAccounts" });
  setWallet(provider, null);
  markConnected(accts[0]);
  maybeOnboard(accts[0]);
  localStorage.setItem("frehold.wallet", JSON.stringify({ type: "injected" }));
  msg("Signed in");
}

export async function connectWallet() {
  if (state.walletAddr) return state.walletAddr;
  openWalletModal();
  throw new Error("Sign in to continue.");
}

// ---- WalletConnect with SESSION PERSISTENCE ----
// On reload: re-init the same SignClient (its localStorage cache restores the
// topic), find the live session, and resume WITHOUT a new QR pairing.
let WC_CLIENT = null;
async function initWC() {
  if (WC_CLIENT) return WC_CLIENT;
  const { SignClient } = await import("https://esm.sh/@walletconnect/sign-client@2.17.0");
  WC_CLIENT = await SignClient.init({
    projectId: window.WC_PROJECT_ID,
    metadata: { name: "Frehold", description: "You bought it. You should own it.",
      url: "http://" + location.host, icons: [] },
  });
  return WC_CLIENT;
}

function wcProvider(client, topic, addr) {
  return { request: ({ method, params }) =>
    method === "eth_requestAccounts" ? Promise.resolve([addr]) :
    client.request({ topic, chainId: "eip155:137", request: { method, params } }) };
}

// Wallet requests can die silently (wedged WC relay, app killed, session dropped)
// leaving the UI awaiting forever. Timeout with a clear message instead.
export function requestWithTimeout(provider, method, params, ms = 60000, what = "wallet") {
  return Promise.race([
    provider.request({ method, params }),
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error(
        what + " request timed out. The connection may be stale; refresh the page and reconnect.")), ms)),
  ]);
}

async function resumeWC() {
  const client = await initWC();
  const sessions = client.session.getAll();
  if (!sessions.length) return false;
  const s = sessions[sessions.length - 1];
  const addr = s.namespaces.eip155.accounts[0].split(":")[2];
  setWallet(wcProvider(client, s.topic, addr), null);
  localStorage.setItem("frehold.wallet", JSON.stringify({ type: "wc" }));
  markConnected(addr);
  return true;
}

export async function connectWC() {
  try {
    if (!window.WC_PROJECT_ID || window.WC_PROJECT_ID.includes("{{")) {
      msg("This sign-in method isn\u2019t configured yet.");
      return;
    }
    document.getElementById("wcbox").style.display = "block";
    const client = await initWC();
    const { uri, approval } = await client.connect({
      requiredNamespaces: { eip155: { methods: ["personal_sign", "eth_sendTransaction"],
        chains: ["eip155:137"], events: ["chainChanged", "accountsChanged"] } },
    });
    const { default: QRCode } = await import("https://esm.sh/qrcode@1.5.4");
    QRCode.toCanvas(document.getElementById("wc-qr"), uri, { width: 220, margin: 1 });
    msg("Pairing ready. Approve it in your wallet app…");
    const session = await approval();
    const addr = session.namespaces.eip155.accounts[0].split(":")[2];
    setWallet(wcProvider(client, session.topic, addr), null);
    localStorage.setItem("frehold.wallet", JSON.stringify({ type: "wc" }));
    markConnected(addr);
    maybeOnboard(addr);
    document.getElementById("wcbox").style.display = "none";
    msg("Device connected");
  } catch (e) { msg("Connection failed: " + (e.message ?? e)); }
}

// ---- session restore on every page load ----
// Order: injected first (instant, no relay round-trip), then WC resume.
// Also subscribe to WC session expiry so a dead session degrades gracefully.
export async function restoreWallet() {
  const saved = localStorage.getItem("frehold.wallet");
  if (!saved) return;
  const { type } = JSON.parse(saved);
  if (type === "invisible") {
    const cached = sessionStorage.getItem("frehold.invisible");
    if (cached) {
      try { await activateInvisibleWallet(JSON.parse(cached), JSON.parse(saved).email); return; }
      catch { sessionStorage.removeItem("frehold.invisible"); }
    }
    localStorage.removeItem("frehold.wallet");
    return;
  }
  try {
    if (type === "wc") {
      const ok = await resumeWC();
      if (ok) {
        const client = await initWC();
        client.core.events.on("session_delete", () => {
          setWallet(null, null);
          localStorage.removeItem("frehold.wallet");
          const btn = document.getElementById("btn-connect");
          btn.classList.remove("connected"); btn.textContent = "Connect";
          msg("Signed out. Sign back in whenever you\u2019re ready.");
        });
        return;
      }
    } else if (type === "injected" && window.ethereum) {
      const accts = await window.ethereum.request({ method: "eth_accounts" });
      if (accts.length) { setWallet(window.ethereum, null); markConnected(accts[0]); return; }
    }
  } catch { /* fall through to not-connected */ }
  localStorage.removeItem("frehold.wallet");
}

// ---- invisible wallet (email door) ----
// Client-side: generate (or restore) a signing key, PIN-encrypt it locally,
// escrow ONLY the ciphertext with the identity service. Server never sees
// the key or the PIN. Export available from the Account page (the rule).
// Migration retry: server demanded a legacy email code — resend the same
// re-seal payload now carrying rotationCode. Kept as a separate function so
// emailDoorGo stays linear; the retry re-encrypts (new salts are FINE — the
// verifier travels with the request, not the stored row).
async function emailDoorGoRetryMigration(email, keyObj, newPin) {
  const hint = document.getElementById("emailhint");
  try {
    hint.textContent = "Verifying code and re-sealing…";
    const newBlob = await encryptWithPin(keyObj, newPin);
    const newProbe = await encryptWithPin({ ok: true }, newPin);
    const { pinVerifier, pinSalt } = await derivePinVerifier(newPin);
    const rr = await fetch(api("/api/wallet/escrow"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, blob: newBlob, checkString: JSON.stringify(newProbe),
        pinVerifier, pinSalt, rotationCode: window.__rotationCode ?? undefined }),
    });
    if (!rr.ok) {
      const j = await rr.json().catch(() => ({}));
      hint.textContent = "Could not upgrade your PIN (" + (j.error ?? rr.status) + "). Sign-in continued; please try again later.";
      window.__rotationCode = null;
      return false;
    }
    window.__rotationCode = null;
    hint.textContent = "PIN upgraded. Your wallet is re-sealed under the new PIN.";
    return true;
  } catch (e) {
    hint.textContent = "Re-seal failed: " + e.message;
    return false;
  }
}

export function showEmailDoor() {
  document.getElementById("emailbox").style.display = "block";
  document.getElementById("email-input").focus();
}

async function deriveBlobKey(pin, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin),
    "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
// Audit round 4: pinVerifier proves PIN knowledge to the server WITHOUT
// transmitting the PIN — the server stores only scrypt(verifier) and compares
// on rotation. Same PBKDF2 params as the blob key but a SEPARATE random salt,
// so the verifier can never be cross-used as a decryption key (different
// HKDF/PBKDF2 output domain by construction of distinct salts + usage).
async function derivePinVerifier(pin) {
  const pinSalt = b64e(crypto.getRandomValues(new Uint8Array(16)));
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin),
    "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: b64d(pinSalt), iterations: 600000, hash: "SHA-256" },
    base, 256);
  return { pinVerifier: b64e(new Uint8Array(bits)), pinSalt };
}
async function encryptWithPin(obj, pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBlobKey(pin, salt);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key,
    new TextEncoder().encode(JSON.stringify(obj)));
  return { salt: b64e(salt), iv: b64e(iv), ciphertext: b64e(new Uint8Array(ct)) };
}
async function decryptWithPin(blob, pin) {
  const key = await deriveBlobKey(pin, b64d(blob.salt));
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64d(blob.iv) },
    key, b64d(blob.ciphertext));
  return JSON.parse(new TextDecoder().decode(pt));
}

export async function emailDoorGo() {
  const hint = document.getElementById("emailhint");
  const email = document.getElementById("email-input").value.trim();
  const pin = document.getElementById("pin-input").value;
  if (!email || !pin) { hint.textContent = "Both email and PIN are needed."; return; }
  try {
    hint.textContent = "Checking…";
    let existing = null;
    const r = await fetch(api("/api/wallet/escrow/" + encodeURIComponent(email)));
    if (r.ok) existing = (await r.json()).blob;
    // Audit follow-up 2026-12-09: the 8-char rule gates NEW accounts only.
    // Short PINs remain offline-crackable against the escrow blob, but
    // blocking existing users out of their own wallets would be worse —
    // instead: a correct short PIN unlocks once, then forces a re-seal
    // under a modern 8+ PIN before continuing (migration, not lockout).
    if (!existing && pin.length < 8) {
      hint.textContent = "PIN needs at least 8 characters — a memorable phrase works great (it guards your whole account).";
      return;
    }
    if (existing) {
      hint.textContent = "Signing you in…";
      let keyObj;
      try { keyObj = await decryptWithPin(existing, pin); }
      catch { hint.textContent = "Wrong PIN for this email."; return; }
      // MIGRATION: legacy short PIN unlocked — require an 8+ replacement and
      // re-seal the blob NOW (rotation payload proves old-PIN knowledge via
      // the probe we just decrypted against).
      if (pin.length < 8) {
        let newPin = "";
        while (newPin.length < 8) {
          newPin = prompt("Your PIN is from before the new security rules. Choose a replacement — at least 8 characters; a memorable phrase works great:") ?? "";
          if (newPin.length < 8) alert("Needs at least 8 characters. Try again — a phrase like 'correct horse battery' is easier than it sounds.");
        }
        hint.textContent = "Re-sealing your wallet with the new PIN…";
        const newBlob = await encryptWithPin(keyObj, newPin);
        const newProbe = await encryptWithPin({ ok: true }, newPin);
        const { pinVerifier, pinSalt } = await derivePinVerifier(newPin);
        const rr = await fetch(api("/api/wallet/escrow"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, blob: newBlob, checkString: JSON.stringify(newProbe),
            pinVerifier, pinSalt, rotationCode: window.__rotationCode ?? undefined }),
        });
        if (rr.status === 401) {
          const j = await rr.json().catch(() => ({}));
          if (j.needRotationCode) {
            // Legacy row: prove mailbox ownership once, then re-POST with the code.
            hint.textContent = "";
            window.__rotationCode = (await askCodeThemed("One-time security check: a 6-digit code was sent to " + email + ".")) ?? "";
            return emailDoorGoRetryMigration(email, keyObj, newPin);
          }
        }
        if (!rr.ok) {
          hint.textContent = "Could not upgrade your PIN (" + ((await rr.json().catch(() => ({}))).error ?? rr.status) + "). Sign-in continued; please try again later.";
        } else {
          hint.textContent = "PIN upgraded. Your wallet is re-sealed under the new PIN.";
        }
      }
      // RESTORE LIBRARY KEYS: if the escrow carries the x25519 content
      // keypair, adopt it as this device's library keypair — but never
      // overwrite one that already exists here (two accounts on one
      // browser must not clobber each other's libraries).
      if (keyObj.libraryKeypair && !localStorage.getItem("frehold.keypair")) {
        localStorage.setItem("frehold.keypair", JSON.stringify({
          secret: keyObj.libraryKeypair.secret,
          publicKey: keyObj.libraryKeypair.publicKey,
          restored: true }));
      }
      await activateInvisibleWallet(keyObj, email);
    } else {
      hint.textContent = "Setting up your account…";
      // Storefront rule: every account gets a name. Collect it now, submit it
      // with the escrow save so the profile exists from the first sign-in.
      // Username is collected in post-signup onboarding (all account types).
      window.__needsOnboarding = true;
      const S = await import("/frehold-signer.js");
      const privateKey = S.generatePrivateKey();
      // LIBRARY KEYS RIDE IN THE ESCROW: without them, a lost device would
      // restore the account but NOT the purchases. The x25519 content keypair
      // is encrypted under the same PIN (server never sees it).
      let libraryKeypair = null;
      try {
        const K = await import("./keys.js?v={{BUILD_STAMP}}");
        const kp = await K.ensureKeyPair();
        libraryKeypair = { secret: b64e(kp.secret), publicKey: b64e(kp.publicKey) };
      } catch (e) { /* locked/absent — restorable later via re-escrow */ }
      const keyObj = { privateKey, ...(libraryKeypair ? { libraryKeypair } : {}) };
      const blob = await encryptWithPin(keyObj, pin);
      // probe retained for legacy compat; real rotation proof is the verifier
      const probe = await encryptWithPin({ ok: true }, pin);
      const { pinVerifier, pinSalt } = await derivePinVerifier(pin);
      const resp = await fetch(api("/api/wallet/escrow"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, blob, checkString: JSON.stringify(probe), pinVerifier, pinSalt }),
      });
      if (!resp.ok) {
        const err = await resp.json().catch(() => ({}));
        if (err.betaGate) {
          // First beta run: prove the email, then retry the save.
          await fetch(api("/api/beta/request"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ email }),
          });
          const code = await askCodeThemed("Enter the 6-digit code we sent to " + email + ".");
          if (!code) { hint.textContent = ""; return; }
          const vr = await fetch(api("/api/beta/verify"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, code }),
          });
          if (!vr.ok) {
            hint.textContent = "That code didn\u2019t work. " + ((await vr.json()).error ?? "");
            return;
          }
          // Retry the escrow save, now that the email is verified.
          const resp2 = await fetch(api("/api/wallet/escrow"), {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ email, blob, checkString: JSON.stringify(probe), pinVerifier, pinSalt }),
          });
          if (!resp2.ok) { hint.textContent = "Save failed: " + (await resp2.json()).error; return; }
        } else {
          hint.textContent = "Save failed: " + (err.error ?? resp.status); return;
        }
      }
      await activateInvisibleWallet(keyObj, email);
    }
    closeWalletModal();
    if (window.__needsOnboarding) { window.__needsOnboarding = false; openOnboarding({ email }); }
  } catch (e) { hint.textContent = "Failed: " + (e.message ?? e); }
}

// Active wallet connects (injected or WalletConnect approval) route through
// here: if the account has no platform username yet, run onboarding. Passive
// session restores deliberately skip this — no nagging on reload.
export async function maybeOnboard(addr) {
  try {
    const r = await fetch(api("/api/creator/status/" + addr.toLowerCase()));
    if (r.ok && !(await r.json()).name) openOnboarding({});
  } catch { /* status unreachable -> stay quiet */ }
}

// ---- Post-signup onboarding: username + reader/creator choice ------------
// Runs once per NEW account (both email and wallet paths). For legacy
// accounts signing in without a server-side name, sign-in triggers it too.
// Email accounts also register their role in the beta pipeline (existing
// /api/beta/signup); wallet accounts record name+role in names.json via the
// signed /api/user/name.
export function openOnboarding(opts = {}) {
  if (document.getElementById("onboard-bg")) return;
  const bg = document.createElement("div");
  bg.id = "onboard-bg";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.65);display:flex;align-items:center;justify-content:center;z-index:99999;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface,#fff);border:1px solid var(--border,#ddd);border-radius:14px;padding:1.8rem;width:min(26rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.4);font-family:inherit">
      <div style="font-weight:600;font-size:1.15rem;margin-bottom:.3rem">Welcome to Frehold</div>
      <div style="color:var(--soft,#666);font-size:.85rem;margin-bottom:1rem">Two quick things and you're in.</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:.6rem;margin-bottom:1rem">
        <button id="ob-buyer" type="button" style="text-align:left;padding:.8rem;border:1.5px solid var(--border,#ddd);border-radius:10px;background:var(--paper,#faf9f6);cursor:pointer;font:inherit">
          <b style="display:block;font-size:.92rem">I want to read</b>
          <span style="color:var(--soft,#666);font-size:.75rem">Buy and keep works forever.</span>
        </button>
        <button id="ob-creator" type="button" style="text-align:left;padding:.8rem;border:1.5px solid var(--border,#ddd);border-radius:10px;background:var(--paper,#faf9f6);cursor:pointer;font:inherit">
          <b style="display:block;font-size:.92rem">I want to publish</b>
          <span style="color:var(--soft,#666);font-size:.75rem">Sell my own work.</span>
        </button>
      </div>
      <label style="display:block;font-size:.8rem;color:var(--soft,#666);margin-bottom:.3rem" for="ob-name">Your username</label>
      <input id="ob-name" maxlength="60" placeholder="How you'll appear everywhere"
        style="width:100%;font:inherit;padding:.65rem .8rem;border:1px solid var(--border,#ccc);border-radius:8px;margin-bottom:.2rem" />
      <div id="ob-hint" style="font-size:.75rem;color:#b00;min-height:1em;margin-bottom:.8rem"></div>
      <button id="ob-go" style="width:100%;font:inherit;font-weight:600;padding:.7rem;border:none;border-radius:8px;background:var(--accent,#6d4aff);color:#fff;cursor:pointer">Enter Frehold</button>
    </div>`;
  document.body.appendChild(bg);
  const picked = { buyer: false, creator: false };
  const paint = () => {
    bg.querySelector("#ob-buyer").style.borderColor = picked.buyer ? "var(--accent,#6d4aff)" : "";
    bg.querySelector("#ob-creator").style.borderColor = picked.creator ? "var(--accent,#6d4aff)" : "";
    bg.querySelector("#ob-buyer").style.background = picked.buyer ? "var(--wash,#f3f1f9)" : "";
    bg.querySelector("#ob-creator").style.background = picked.creator ? "var(--wash,#f3f1f9)" : "";
  };
  bg.querySelector("#ob-buyer").onclick = () => { picked.buyer = !picked.buyer; if (picked.buyer) picked.creator = false; paint(); };
  bg.querySelector("#ob-creator").onclick = () => { picked.creator = !picked.creator; if (picked.creator) picked.buyer = false; paint(); };
  bg.querySelector("#ob-go").onclick = async () => {
    const name = bg.querySelector("#ob-name").value.trim();
    const hint = bg.querySelector("#ob-hint");
    if (!picked.buyer && !picked.creator) { hint.textContent = "Pick one to start (you can do both later)."; return; }
    if (!name || !/^[a-zA-Z0-9 ._\-'()]{1,60}$/.test(name)) { hint.textContent = "Pick a username — letters, digits, spaces and ._'-(), up to 60."; return; }
    const role = picked.buyer ? "buyer" : "creator";
    hint.style.color = "var(--soft,#666)"; hint.textContent = "Setting up…";
    try {
      const addr = state.walletAddr;
      // Universal name claim: signed (invisible wallets sign silently).
      const S = await import("/frehold-signer.js");
      const message = "frehold-onboard:v1:" + addr.toLowerCase() + ":" + Math.floor(Date.now() / 86400000);
      const sig = await state.provider.request({ method: "personal_sign", params: [message, addr] });
      const r = await fetch(api("/api/user/name"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: addr, sig, message, name, role }) });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        hint.style.color = "#b00";
        hint.textContent = j.error ?? "Could not save your username (" + r.status + ").";
        return;
      }
      // Email accounts: also register the role in the beta pipeline.
      if (opts.email) {
        await fetch(api("/api/beta/signup"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: opts.email, penName: name, role }) }).catch(() => {});
      }
      // Local identity: session + header refresh with the new name.
      try {
        const sess = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null");
        if (sess) { sess.penName = name; sessionStorage.setItem("frehold.invisible", JSON.stringify(sess)); }
      } catch {}
      try { sessionStorage.removeItem("__frehold_pen_cache"); } catch {}
      refreshHeaderIdentity(addr);
      bg.remove();
      msg("Welcome, " + name + "!");
    } catch (e) {
      hint.style.color = "#b00"; hint.textContent = "Something went wrong — try again.";
    }
  };
  setTimeout(() => bg.querySelector("#ob-name").focus(), 50);
}

// Themed 6-digit code entry (replaces native prompt()): a promise that
// resolves with the code, or null when dismissed. Rendered in its own fixed
// overlay ABOVE the wallet modal (z-index stacking), so async re-renders of
// the underlying modal (balance fetches, hints) can never displace it or
// steal its dismissal — the two bugs the native prompt had (vanishing under
// mobile keyboards, off-brand OS chrome).
export function askCodeThemed(message) {
  return new Promise((resolve) => {
    const bg = document.createElement("div");
    bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.65);display:flex;align-items:center;justify-content:center;z-index:99999;padding:1rem";
    bg.innerHTML = `
      <div style="background:var(--surface,#fff);border:1px solid var(--border,#ddd);border-radius:var(--radius,12px);padding:1.6rem 1.8rem;width:min(24rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.4);text-align:center;font-family:inherit">
        <div style="font-weight:600;font-size:1.05rem;margin-bottom:.4rem">Check your email</div>
        <div style="color:var(--soft,#666);font-size:.85rem;margin-bottom:1rem">${message}</div>
        <input id="ac-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6-digit code"
          style="font:inherit;font-size:1.3rem;letter-spacing:.4em;text-align:center;width:100%;padding:.6rem;border:1px solid var(--border,#ccc);border-radius:8px;margin-bottom:.2rem" />
        <div id="ac-hint" style="font-size:.75rem;color:#b00;min-height:1em;margin-bottom:.8rem"></div>
        <div style="display:flex;gap:.8rem;justify-content:center">
          <button id="ac-cancel" style="font:inherit;padding:.5rem 1.2rem;border-radius:8px;border:1px solid var(--border,#ccc);background:transparent;cursor:pointer">Cancel</button>
          <button id="ac-ok" style="font:inherit;padding:.5rem 1.2rem;border-radius:8px;border:1px solid var(--accent,#6d4aff);background:var(--accent,#6d4aff);color:#fff;cursor:pointer;font-weight:600">Verify</button>
        </div>
      </div>`;
    document.body.appendChild(bg);
    const input = bg.querySelector("#ac-code");
    const hint = bg.querySelector("#ac-hint");
    input.focus();
    const done = (v) => { bg.remove(); resolve(v); };
    const submit = () => {
      const v = (input.value ?? "").replace(/\D/g, "");
      if (v.length !== 6) { hint.textContent = "Enter the 6 digits from the email."; return; }
      done(v);
    };
    bg.querySelector("#ac-ok").onclick = submit;
    bg.querySelector("#ac-cancel").onclick = () => done(null);
    input.onkeydown = (e) => { if (e.key === "Enter") submit(); };
  });
}

export async function activateInvisibleWallet(keyObj, email) {
  const S = await import("/frehold-signer.js");
  const account = S.privateKeyToAccount(keyObj.privateKey);
  setInvisible({ account, email });
  setWallet({
    request: async ({ method, params }) => {
      if (method === "eth_requestAccounts" || method === "eth_accounts")
        return [account.address];
      if (method === "personal_sign") {
        const [hexMsg, addr] = params;
        // params[0] may be plain text (our signedCall) or 0x-hex (standard
        // wallets pass hex of utf8). Route correctly: plain text -> signMessage
        // string form (viem hashes with the EIP-191 prefix); 0x-hex -> raw form
        // (signs those exact bytes). Misrouting signs garbage and the server's
        // ecrecover yields a different address -> 401.
        const isHex = typeof hexMsg === "string" && /^0x[0-9a-fA-F]*$/.test(hexMsg) && hexMsg.length % 2 === 0;
        return account.signMessage(isHex
          ? { message: { raw: hexMsg } }
          : { message: hexMsg });
      }
      throw new Error("invisible wallet: unsupported method " + method);
    },
  }, null);
  localStorage.setItem("frehold.wallet", JSON.stringify({ type: "invisible", email }));
  sessionStorage.setItem("frehold.invisible", JSON.stringify(keyObj));
  markConnected(account.address);
  msg("Account ready. That\u2019s all there was to it.");
}
