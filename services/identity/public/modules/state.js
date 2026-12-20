// Mutable shared state, module-singletons. Imported by reference everywhere;
// assignments go through setWallet()/setKeyPair() so every module sees the change.
export const state = {
  provider: null,      // active EIP-1193 provider (injected / WC / invisible)
  walletAddr: null,
  invisible: null,     // { account, email } when email-door wallet active
  keypair: null,       // X25519 decryption keypair { secret, publicKey }
};
export function setWallet(provider, addr) { state.provider = provider; state.walletAddr = addr; }
export function setInvisible(invisible) { state.invisible = invisible; }
export function setKeyPair(kp) { state.keypair = kp; }

// Unified identity session: ONE signature per 12h covers buyer AND creator
// actions (everything except money actions, which stay per-action by
// doctrine). Persisted (localStorage), wallet-keyed. Locking the library
// clears it. Legacy two-cache layout (frehold.proof + frehold.creatorSession)
// is read and merged; writes go to frehold.proof only.
export let SESSION_PROOF = null;
const SESSION_MS = 12 * 60 * 60 * 1000;
export function sessionProofValid(addr) {
  return !!SESSION_PROOF && SESSION_PROOF.wallet === addr.toLowerCase() &&
    SESSION_PROOF.until > Date.now();
}
export function loadSessionProof() {
  if (SESSION_PROOF) return;
  try {
    // New unified cache first...
    const p = JSON.parse(localStorage.getItem("frehold.proof"));
    if (p && p.until > Date.now()) { SESSION_PROOF = p; return; }
    // ...then the legacy creator cache (addr+until shape).
    const c = JSON.parse(localStorage.getItem("frehold.creatorSession"));
    if (c && c.addr && c.until > Date.now()) {
      SESSION_PROOF = { wallet: c.addr, sig: c.sig, msg: c.msg, ts: c.until - SESSION_MS, until: c.until };
    }
  } catch { /* corrupt -> stay unverified */ }
}
export function saveSessionProof(p) {
  SESSION_PROOF = p;
  localStorage.setItem("frehold.proof", JSON.stringify(p));
}
export function clearSessionProof() {
  SESSION_PROOF = null;
  localStorage.removeItem("frehold.proof");
  localStorage.removeItem("frehold.creatorSession");
}
// Returns the valid unified session for addr, acquiring one via the wallet if
// needed (one signature per 12h). Declined -> null (caller decides fallback).
export async function ensureIdentitySession(addr) {
  loadSessionProof();
  if (sessionProofValid(addr)) return SESSION_PROOF;
  const provider = state.provider;
  if (!provider) return null;
  const until = Date.now() + SESSION_MS;
  const msgText = "frehold-session:v1:" + addr.toLowerCase() + ":" + until;
  // Tell the user WHY the wallet is waking up BEFORE the request hangs —
  // hardware wallets (Tangem) surface the prompt in their own app and the
  // browser tab can look frozen while it waits.
  try {
    const { msg } = await import("./helpers.js?v={{BUILD_STAMP}}");
    msg("Signing in: one confirmation in your wallet activates 12 hours of seamless access. Check the Tangem app if prompted…", true);
  } catch { /* toast unavailable -> still sign */ }
  try {
    const sig = await provider.request({ method: "personal_sign", params: [msgText, addr] });
    const proof = { wallet: addr.toLowerCase(), sig, msg: msgText, ts: Date.now(), until };
    saveSessionProof(proof);
    try { (await import("./helpers.js?v={{BUILD_STAMP}}")).msg(""); } catch {}
    return proof;
  } catch { return null; } // declined -> callers fall back to per-action signing
}
loadSessionProof();
