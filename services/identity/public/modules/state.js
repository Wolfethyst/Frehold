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

// Session verification proof: ONE signature per 12h, persisted (localStorage),
// wallet-keyed. Locking the library clears it.
export let SESSION_PROOF = null;
export function sessionProofValid(addr) {
  return SESSION_PROOF && SESSION_PROOF.wallet === addr &&
    Date.now() - SESSION_PROOF.ts < 12 * 60 * 60 * 1000;
}
export function loadSessionProof() {
  try {
    const p = JSON.parse(localStorage.getItem("frehold.proof"));
    if (p && Date.now() - p.ts < 12 * 60 * 60 * 1000) SESSION_PROOF = p;
  } catch { /* corrupt -> stay unverified */ }
}
export function saveSessionProof(p) {
  SESSION_PROOF = p;
  localStorage.setItem("frehold.proof", JSON.stringify(p));
}
export function clearSessionProof() {
  SESSION_PROOF = null;
  localStorage.removeItem("frehold.proof");
}
loadSessionProof();
