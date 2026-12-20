// Lane 1 checkout: USDC payment with honest split, then existing key-wrap.
// Money never pools: the buyer's wallet pays the creator's address directly.
// This module only VERIFIES and orchestrates — crypto's only sanctioned
// appearance in the flow, with the checkout dialogue per copy doctrine.
import { msg, api, getCart, removeFromCart, checkoutStatus, checkoutStatusClose } from "./helpers.js?v={{BUILD_STAMP}}";
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet, requestWithTimeout } from "./wallet.js?v={{BUILD_STAMP}}";
import { ensureKeyPair } from "./keys.js?v={{BUILD_STAMP}}";
import { show, saveReceipt, downloadReceipt } from "./views.js?v={{BUILD_STAMP}}";
import { gaslessPay, walletIsInvisible } from "./gasless.js?v={{BUILD_STAMP}}";
import { euConsentCheckbox, euSessionConsent, EU_CONSENT_VERSION } from "./helpers.js?v={{BUILD_STAMP}}";
import { ensureFunds } from "./funds.js?v={{BUILD_STAMP}}";


// Stamp catalog metadata (mediaType, tracks) onto a receipt so the library
// and player can render the right thing without extra fetches.
async function stampMeta(receipt, titleId) {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    const t = cat.titles.find((x) => x.id === titleId);
    if (t) {
      receipt.title = t.title;
      receipt.mediaType = t.mediaType;
      if (t.tracks) receipt.tracks = t.tracks;
    }
  } catch { /* metadata is best-effort; the receipt works without it */ }
  return receipt;
}

const ERC20_ABI = [
  { name: "transfer", type: "function", stateMutability: "nonpayable",
    inputs: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }],
    outputs: [{ name: "", type: "bool" }] },
];

// Invisible (email) users sign silently in-browser — telling them to "open
// their wallet" is confusing. External wallets need explicit instructions.
function walletNeedsUserAction() {
  return !(state.invisible && state.provider);
}
function statusSignCopy() {
  return walletNeedsUserAction()
    ? "<b>Action needed in your wallet:</b><br>Open your wallet and SIGN the purchase authorization."
    : "Authorizing your purchase securely — no action needed.";
}
function statusApproveCopy(amountHtml) {
  return walletNeedsUserAction()
    ? "<b>Action needed in your wallet:</b><br>APPROVE the payment of <b>$" + amountHtml + "</b>"
    : "Completing your payment of <b>$" + amountHtml + "</b>…";
}

// Early-warning banner for external wallets (hardware/injected): the wallet
// receives a signature request the instant this panel renders — before the
// transfer — so surface it in-page rather than leaving it as a silent phone
// prompt the user was never told to look for.
function extWalletBanner() {
  if (!walletNeedsUserAction()) return "";
  return "<div style=\"background:#fff8e1;border:1px solid #e0c46c;border-radius:8px;padding:.6rem .9rem;margin-bottom:.8rem;font-size:.85rem\"><b>Approve in your wallet</b> — the request is waiting there now (on phone apps, check notifications).</div>";
}

// Price lookups used by the pre-signature funds gate: the chain balance is
// authoritative, and so is the catalog price at decision time. Small race
// (price change mid-checkout) is accepted: the server re-validates amounts
// on the intent and rejects mismatches anyway.
async function collectionPrice(collectionId) {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    const col = (cat.collections ?? []).find((c) => c.id === collectionId);
    return col ? Number(col.priceUsd) : null;
  } catch { return null; }
}

async function titlePrice(titleId) {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    const t = cat.titles.find((x) => x.id === titleId);
    return t ? Number(t.priceUsd) : null;
  } catch { return null; }
}
async function cartTotal(ids) {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    let sum = 0;
    for (const id of ids) {
      const t = cat.titles.find((x) => x.id === id);
      if (!t) return null; // unknown title -> can't gate accurately; skip
      sum += Number(t.priceUsd);
    }
    return sum;
  } catch { return null; } // catalog unreachable -> skip the gate, server validates anyway
}

// BUY SIGNATURE: one wallet signature authorizes a purchase (or a whole
// cart). Message: frehold-buy:v1:<titleIds comma-joined, sorted>:<paymentRef>:<dayWindow>
// — mirrors the server's buyGate exactly. dayWindow allows yesterday's window
// too, so a checkout that spans midnight keeps working without a re-sign.
export async function buySignature(addr, titleIds, paymentRef) {
  const dayWindow = Math.floor(Date.now() / 86400000);
  const msg = ["frehold-buy", "v1", [...titleIds].sort().join(","), paymentRef, String(dayWindow)].join(":");
  const sig = await requestWithTimeout(state.provider, "personal_sign", [msg, addr], 60000,
    "signing your purchase authorization");
  return { sig, msg };
}

// Poll with jitter + gentle backoff: avoids a synchronized poll herd when
// several buyers confirm at once (launch morning). First polls are quick,
// then spacing grows toward 10s with ±20% jitter, capped at 60 attempts.
async function pollIntent(intentId) {
  let delay = 3000;
  for (let i = 0; i < 60; i++) {
    let pi;
    try { pi = await (await fetch(api("/api/payments/intent/" + intentId))).json(); }
    catch { await new Promise((r) => setTimeout(r, delay)); continue; } // transient network blip: keep polling
    if (pi.status === "paid") return "paid";
    if (pi.status === "expired") return "expired";
    const jitter = 0.8 + Math.random() * 0.4; // 0.8x..1.2x
    await new Promise((r) => setTimeout(r, Math.min(delay, 10000) * jitter));
    delay = Math.min(delay * 1.3, 10000);
  }
  return "timeout";
}

// CART CHECKOUT: one intent for every cart title → ONE USDC transfer →
// ONE signature covering the whole cart → per-title /api/purchase calls
// each carrying that same signature. Money never pools; the buyer's wallet
// pays the creators directly and the signature proves intent to buy.

// EU instant-supply consent gate. BLOCKING: resolves true only when the
// buyer ticked the box (remembered for the session). Shown to EVERY buyer,
// everywhere — geodetection is unreliable and one unwaived EU sale is worse
// than one extra click.
async function requireEuConsent() {
  if (euSessionConsent()) return true;
  const panel = document.getElementById("checkout-status") ?? document.body;
  const holder = document.createElement("div");
  holder.id = "eu-consent-holder";
  holder.style.cssText = "margin-top:.8rem;max-width:34rem;margin-left:auto;margin-right:auto";
  const { checkbox } = euConsentCheckbox(holder);
  panel.appendChild(holder);
  checkbox.scrollIntoView({ block: "nearest", behavior: "smooth" });
  const proceedBtn = document.createElement("button");
  proceedBtn.textContent = "Continue to payment";
  proceedBtn.disabled = true;
  proceedBtn.style.cssText = "font:inherit;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:8px;padding:.7rem 1.6rem;cursor:not-allowed;font-weight:600;opacity:.5;margin-top:.8rem";
  holder.appendChild(proceedBtn);
  return await new Promise((resolve) => {
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        proceedBtn.disabled = false;
        proceedBtn.style.cursor = "pointer";
        proceedBtn.style.opacity = "1";
      } else {
        proceedBtn.disabled = true;
        proceedBtn.style.cursor = "not-allowed";
        proceedBtn.style.opacity = ".5";
      }
    });
    proceedBtn.addEventListener("click", () => {
      holder.remove();
      resolve(true);
    });
  });
}

export async function checkoutCart() {
  try {
    const ids = getCart();
    if (!ids.length) { msg("Your cart is empty."); return; }
    const addr = await connectWallet();
    // Order fix (card-first buyers): funds check BEFORE any signature —
    // not even the library-key derivation sign should fire for a wallet
    // that can't pay yet. KeyPair is ensured only once purchase proceeds.
    checkoutStatus("Checking your balance…");

    // 0. LIVE funds gate BEFORE anything else: no signature should ever be
    // requested for a purchase the wallet provably can't complete. The
    // balance is read fresh from the chain here, not trusted from a pill.
    {
      const funded = await ensureFunds(addr, await cartTotal(ids));
      if (!funded) { checkoutStatusClose(); msg("Checkout paused — add funds and try again. Your cart is saved."); return; }
    }
    // Funds confirmed: NOW ensure library keys (may derive a wallet sig —
    // invisible wallets sign silently; external ones see the derivation
    // request only after the purchase is actually payable).
    checkoutStatus(walletNeedsUserAction()
      ? extWalletBanner() + "One more confirmation in your wallet sets up your library encryption. It cannot move funds."
      : "Setting up your secure library…");
    await ensureKeyPair();

    // EU consent (blocking): instant-supply waiver before any payment.
    checkoutStatus(extWalletBanner() + "One final confirmation before payment…");
    const euOk = await requireEuConsent();
    if (!euOk) { checkoutStatusClose(); msg("Purchase paused — you can try again anytime."); return; }
    window.__freholdEuConsent = { version: EU_CONSENT_VERSION, at: new Date().toISOString() };

    // 1. One intent covering all cart titles.
    const ir = await fetch(api("/api/payments/intent"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ titleIds: ids, buyerAddress: addr, euConsent: window.__freholdEuConsent ?? null }),
    });
    if (!ir.ok) { msg("Checkout failed: " + (await ir.text())); return; }
    const intent = await ir.json();

    // 2. One signature covers the whole cart, bound to THIS payment's intent id.
    checkoutStatus(extWalletBanner() + statusSignCopy() +
      "<br><span style=\"font-weight:400;color:var(--soft)\">One signature covers your whole cart.</span>");
    const { sig, msg: buyMsg } = await buySignature(addr, ids, intent.id);

    // 3. One USDC transfer for the whole cart.
    checkoutStatus(extWalletBanner() + statusApproveCopy(intent.amount) +
      " going straight to the" +
      " creator(s) for " + (intent.itemCount ?? ids.length) + " works." +
      "<br><span style=\"font-weight:400;color:var(--soft)\">All sales final; your licenses can be resold later through the marketplace.</span>");
    let txHash;
    if (walletIsInvisible()) {
      // Invisible wallet: gasless EIP-3009 — buyer signs, relayer submits.
      // No custody: funds move buyer -> creator under the buyer's signature.
      const g = await gaslessPay(intent, intent.totalUnits);
      txHash = g.txHash;
    } else {
      const calldata = erc20TransferCalldata(intent.to, intent.totalUnits);
      txHash = await state.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: addr, to: intent.usdc, value: "0x0", data: calldata }],
      });
    }
    checkoutStatus("Confirming your payment on-chain (usually within a minute or two)…");

    // 4. Poll the watcher until the server sees the transfer.
    const outcome = await pollIntent(intent.id);
    if (outcome === "expired") { checkoutStatusClose(); msg("That payment window expired. Please try again."); return; }
    if (outcome !== "paid") { checkoutStatusClose(); msg("We haven't seen your payment yet. If you sent it, it will confirm on its own shortly. Contact support if it doesn't."); return; }

    // 5. Unwrap every cart title with the same cart-wide signature.
    const purchased = [];
    for (const tid of ids) {
      const r = await fetch(api("/api/purchase/" + tid), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ buyerPublicKeyBase64: b64ePub(), buyerAddress: addr,
          sig, msg: buyMsg, paymentRef: intent.id }),
      });
      if (!r.ok) { msg("Paid, but a title couldn't be delivered: " + (await r.text())); break; }
      const receipt = await stampMeta(await r.json(), tid);
      receipt.titleId = tid;
      receipt.paymentTx = txHash;
      saveReceipt(receipt);
      downloadReceipt(receipt);
      purchased.push(tid);
    }
    for (const tid of purchased) removeFromCart(tid);
    if (purchased.length === ids.length) {
      checkoutStatusClose();
    msg("Cart purchased. Receipts are downloading for every work, and they never expire.");
    } else {
      checkoutStatusClose();
      msg("Partially delivered — the remaining titles can be retried from your cart.");
    }
    show("library");
  } catch (e) { checkoutStatusClose(); msg(e.message); }
}
window.checkoutCart = checkoutCart;

export async function buyWithPayment(titleId) {
  try {
    const addr = await connectWallet();
    // Order fix (card-first buyers): funds check BEFORE any signature —
    // derivation sign included. ensureKeyPair deferred until purchase proceeds.
    checkoutStatus("Checking your balance…");

    // 0. LIVE funds gate BEFORE anything else (see cart path rationale):
    // check the chain balance first; only when the purchase is actually
    // possible does any signature request go out.
    {
      const price = await titlePrice(titleId);
      const funded = await ensureFunds(addr, price);
      if (!funded) { checkoutStatusClose(); msg("Purchase paused — add funds and try again anytime."); return; }
    }
    // Funds confirmed: NOW ensure library keys (may derive a wallet sig —
    // invisible wallets sign silently; external ones see the derivation
    // request only after the purchase is actually payable).
    checkoutStatus(walletNeedsUserAction()
      ? extWalletBanner() + "One more confirmation in your wallet sets up your library encryption. It cannot move funds."
      : "Setting up your secure library…");
    await ensureKeyPair();

    // EU consent (blocking): instant-supply waiver before any payment.
    checkoutStatus(extWalletBanner() + "One final confirmation before payment…");
    const euOk = await requireEuConsent();
    if (!euOk) { checkoutStatusClose(); msg("Purchase paused — you can try again anytime."); return; }
    window.__freholdEuConsent = { version: EU_CONSENT_VERSION, at: new Date().toISOString() };

    // 1. Intent: server computes the split and returns pay-to addresses.
    const ir = await fetch(api("/api/payments/intent"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ titleId, buyerAddress: addr, euConsent: window.__freholdEuConsent ?? null }),
    });
    if (!ir.ok) { msg("Checkout failed: " + (await ir.text())); return; }
    const intent = await ir.json();


    // 2. Buyer's wallet sends USDC direct to the creator — money never pools.
    //    state.provider works for injected wallets AND WalletConnect sessions.
    //    Raw JSON-RPC: USDC contract call, calldata = transfer(to, total).
    //    Beta interim: full price in one transfer to the creator's payout
    //    address; the 5% fee is settled from the ledger manually until the
    //    payment-contract era encodes the split. Simple, honest, visible.
    // 2. One signature bound to this intent, then the USDC transfer.
    checkoutStatus(extWalletBanner() + statusSignCopy() +
      "<br><span style=\"font-weight:400;color:var(--soft)\">This signature proves you authorized this purchase. It does not move funds.</span>");
    const { sig, msg: buyMsg } = await buySignature(addr, [titleId], intent.id);
    checkoutStatus(extWalletBanner() + statusApproveCopy(intent.amount) +
      " going straight to the creator." +
      "<br><span style=\"font-weight:400;color:var(--soft)\">All sales final; your license can be resold later through the marketplace.</span>");
    let txHash;
    if (walletIsInvisible()) {
      // Invisible wallet: gasless EIP-3009 — buyer signs, relayer submits.
      // No custody: funds move buyer -> creator under the buyer's signature.
      const g = await gaslessPay(intent, intent.totalUnits);
      txHash = g.txHash;
    } else {
      const calldata = erc20TransferCalldata(intent.to, intent.totalUnits);
      txHash = await state.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: addr, to: intent.usdc, value: "0x0", data: calldata }],
      });
    }

    checkoutStatus("Confirming your payment on-chain (usually within a minute or two)…");

    // 3. Poll the watcher until the server sees the transfer.
    const outcome = await pollIntent(intent.id);
    if (outcome === "expired") { checkoutStatusClose(); msg("That payment window expired. Please try again."); return; }
    if (outcome !== "paid") { checkoutStatusClose(); msg("We haven't seen your payment yet. If you sent it, it will confirm on its own shortly. Contact support if it doesn't."); return; }

    // 4. Paid: existing purchase flow wraps the key to the buyer.
    const r = await fetch(api("/api/purchase/" + titleId), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerPublicKeyBase64: b64ePub(), buyerAddress: addr }),
    });
    if (!r.ok) { msg("Purchase failed after payment: " + (await r.text())); return; }
    const receipt = await stampMeta(await r.json(), titleId);
    receipt.titleId = titleId;
    receipt.paymentTx = txHash || null;
    saveReceipt(receipt);
    downloadReceipt(receipt);
    checkoutStatusClose();
    msg("Purchased. Your receipt is downloading, and it never expires.");
    show("library");
  } catch (e) { checkoutStatusClose(); msg(e.message); }
}

function b64ePub() {
  // encode the X25519 public key to base64 (same as helpers.b64e)
  return btoa(String.fromCharCode(...state.keypair.publicKey));
}

// ABI-encoded transfer(address,uint256) — pure JS, no deps.
function erc20TransferCalldata(to, unitsStr) {
  const pad = (hex, len) => hex.replace(/^0x/, "").padStart(len * 2, "0");
  const addrHex = pad(to, 32);
  const amt = BigInt(unitsStr).toString(16);
  const amtHex = amt.padStart(64, "0");
  return "0xa9059cbb" + addrHex + amtHex;
}

// Bundle checkout: one intent for the whole collection, one USDC transfer,
// then unwrap each title's key individually (the server records per-title
// splits in the ledger; receipts land per title).
export async function buyCollection(collectionId) {
  try {
    const addr = await connectWallet();
    // Order fix (card-first buyers): funds check before any signature.
    checkoutStatus("Checking your balance…");
    // 0. LIVE funds gate BEFORE anything else (same rationale as the other
    // paths): read the chain balance before any signature request.
    {
      const price = await collectionPrice(collectionId);
      const funded = await ensureFunds(addr, price);
      if (!funded) { checkoutStatusClose(); msg("Purchase paused — add funds and try again anytime."); return; }
    }
    // Funds confirmed: NOW ensure library keys (may derive a wallet sig —
    // invisible wallets sign silently; external ones see the derivation
    // request only after the purchase is actually payable).
    checkoutStatus(walletNeedsUserAction()
      ? extWalletBanner() + "One more confirmation in your wallet sets up your library encryption. It cannot move funds."
      : "Setting up your secure library…");
    await ensureKeyPair();

    // EU consent (blocking): instant-supply waiver before any payment.
    checkoutStatus(extWalletBanner() + "One final confirmation before payment…");
    const euOk = await requireEuConsent();
    if (!euOk) { checkoutStatusClose(); msg("Purchase paused — you can try again anytime."); return; }
    window.__freholdEuConsent = { version: EU_CONSENT_VERSION, at: new Date().toISOString() };
    const ir = await fetch(api("/api/payments/intent"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ collectionId, buyerAddress: addr, euConsent: window.__freholdEuConsent ?? null }),
    });
    if (!ir.ok) { msg("Checkout failed: " + (await ir.text())); return; }
    const intent = await ir.json();
    const pi0 = await (await fetch(api("/api/payments/intent/" + intent.id))).json();
    // The signature request goes out NOW for external wallets — say so
    // before firing it, not after (a silent wallet prompt = dead checkout).
    checkoutStatus(extWalletBanner() + statusSignCopy() +
      "<br><span style=\"font-weight:400;color:var(--soft)\">One signature covers the whole bundle.</span>");
    const { sig, msg: buyMsg } = await buySignature(addr, pi0.titleIds ?? [], intent.id);

    checkoutStatus(extWalletBanner() + statusApproveCopy(intent.amount) +
      " going straight to" +
      " the creator for " + intent.itemCount + " titles." +
      "<br><span style=\"font-weight:400;color:var(--soft)\">All sales final.</span>");
    let txHash;
    if (walletIsInvisible()) {
      // Invisible wallet: gasless EIP-3009 — buyer signs, relayer submits.
      // No custody: funds move buyer -> creator under the buyer's signature.
      const g = await gaslessPay(intent, intent.totalUnits);
      txHash = g.txHash;
    } else {
      const calldata = erc20TransferCalldata(intent.to, intent.totalUnits);
      txHash = await state.provider.request({
        method: "eth_sendTransaction",
        params: [{ from: addr, to: intent.usdc, value: "0x0", data: calldata }],
      });
    }
    checkoutStatus("Confirming your payment on-chain (usually within a minute or two)…");

    const outcome = await pollIntent(intent.id);
    if (outcome === "expired") { checkoutStatusClose(); msg("That payment window expired. Please try again."); return; }
    if (outcome !== "paid") { checkoutStatusClose(); msg("We haven't seen your payment yet."); return; }

    // Unwrap each title in the bundle (signature attached to each).
    const pi = pi0;
    for (const tid of pi.titleIds ?? []) {
      const r = await fetch(api("/api/purchase/" + tid), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ buyerPublicKeyBase64: b64ePub(), buyerAddress: addr,
          sig, msg: buyMsg, paymentRef: intent.id }),
      });
      if (!r.ok) { msg("Couldn't wrap a title in your bundle: " + (await r.text())); return; }
      const receipt = await stampMeta(await r.json(), tid);
      receipt.titleId = tid;
      receipt.paymentTx = txHash;
      saveReceipt(receipt);
      downloadReceipt(receipt);
    }
    checkoutStatusClose();
    msg("Bundle purchased. Receipts are downloading for every title.");
    show("library");
  } catch (e) { checkoutStatusClose(); msg(e.message); }
}
