// Funds: USDC balance pill + top-up flow.
// Header pill shows the connected wallet's USDC balance next to the account
// name; clicking opens the top-up modal. Checkout consults ensureFunds()
// before asking for a transfer — if short, the top-up modal appears and the
// checkout resumes automatically once the balance covers the amount.
//
// Onramp: when FREHOLD_ONRAMP_URL is configured (provider integration live),
// the modal embeds/links the provider widget instead of the manual send
// instructions. Until then the honest fallback: your address, a QR, and the
// exact shortfall — usable from any exchange or wallet.
import { api, msg } from "./helpers.js";
import { state } from "./state.js";

const PILL_ID = "funds-pill";
let lastKnown = null; // { balanceUsd, address }

export async function fetchUsdcBalance(addr) {
  const r = await fetch(api("/api/wallet/usdc-balance?address=" + addr));
  if (!r.ok) throw new Error((await r.text()) || "balance lookup failed");
  const j = await r.json();
  lastKnown = { balanceUsd: j.balanceUsd, address: j.address, onramp: j.onramp };
  return lastKnown;
}

export function refreshFundsPill(addr) {
  const pill = document.getElementById(PILL_ID);
  if (!pill) return;
  if (!addr) { pill.style.display = "none"; return; }
  pill.style.display = "";
  pill.textContent = "…";
  fetchUsdcBalance(addr)
    .then((b) => { pill.textContent = "$" + b.balanceUsd + " USDC"; pill.title = "Your USDC balance — click to top up"; })
    .catch(() => { pill.textContent = "$—"; pill.title = "Balance unavailable"; });
}

// Top-up modal. Returns a promise resolving true when toppedUpSufficient.
// opts: { needUsd, onPoll } — needUsd shows the shortfall explicitly.
export function openTopUpModal(opts = {}) {
  document.getElementById("tu-modal")?.remove();
  const addr = state.walletAddr;
  const bg = document.createElement("div");
  bg.id = "tu-modal";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.55);display:flex;align-items:center;justify-content:center;z-index:9997;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1.8rem 1.9rem;width:min(30rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.3);text-align:center">
      <div style="font-weight:600;font-size:1.15rem;margin-bottom:.4rem">Top up USDC</div>
      <p style="color:var(--soft);font-size:.88rem;line-height:1.5;margin:0 0 1rem" id="tu-sub">
        ${opts.needUsd
          ? "You need <b>$" + Number(opts.needUsd).toFixed(2) + "</b> more to complete this purchase."
          : "USDC is a digital dollar — always worth exactly $1."}
      </p>
      <div id="tu-body"></div>
      <div id="tu-status" style="margin-top:.8rem;color:var(--soft);font-size:.8rem"></div>
      <div style="display:flex;gap:.8rem;justify-content:center;margin-top:1rem">
        <button id="tu-refresh" class="ghost" style="font:inherit;padding:.5rem 1.1rem">Refresh balance</button>
        <button id="tu-close" style="font:inherit;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:8px;padding:.5rem 1.3rem;cursor:pointer;font-weight:600">Close</button>
      </div>
    </div>`;
  document.body.appendChild(bg);

  const body = bg.querySelector("#tu-body");
  const status = bg.querySelector("#tu-status");

  const render = (b) => {
    if (b?.onramp?.url) {
      body.innerHTML = `
        <a href="${b.onramp.url}" target="_blank" rel="noopener"
           style="display:block;padding:.8rem;border:1px solid var(--accent);border-radius:10px;color:var(--accent);font-weight:600;text-decoration:none">
          Buy USDC with your card — ${(b.onramp.provider ?? "onramp")} handles the conversion</a>
        <p style="color:var(--soft);font-size:.8rem;margin-top:.6rem">A one-time identity check (similar to verifying a PayPal account — most buyers finish in about five minutes), then a quick top-up with your saved card whenever your balance runs low.</p>`;
    } else {
      body.innerHTML = `
        <p style="font-size:.85rem;margin:0 0 .6rem">Send USDC (Polygon) to your wallet:</p>
        <div style="font-family:ui-monospace,monospace;font-size:.78rem;background:var(--paper);border:1px solid var(--border);border-radius:8px;padding:.6rem;word-break:break-all;cursor:pointer" title="Click to copy" onclick="navigator.clipboard.writeText('${addr}');this.nextElementSibling.textContent='Copied ✓'">
          ${addr}</div>
        <div style="font-size:.75rem;color:var(--soft);margin-top:.3rem">Click the address to copy it. Works from any exchange or wallet that supports USDC on Polygon.</div>`;
    }
  };

  render(lastKnown);
  fetchUsdcBalance(addr).then(render).catch(() => {});

  return new Promise((resolve) => {
    let closed = false;
    const done = (v) => { if (!closed) { closed = true; bg.remove(); clearInterval(iv); resolve(v); } };
    bg.querySelector("#tu-close").onclick = () => done(false);
    bg.querySelector("#tu-refresh").onclick = async () => {
      status.textContent = "Checking…";
      try {
        const b = await fetchUsdcBalance(addr);
        render(b);
        if (opts.needUsd && Number(b.balanceUsd) >= Number(opts.needUsd)) {
          status.textContent = "Balance updated: $" + b.balanceUsd + ".";
          setTimeout(() => done(true), 600);
          return;
        }
        status.textContent = "Balance: $" + b.balanceUsd + ". Keep going — we'll check automatically too.";
      } catch { status.textContent = "Couldn't reach the balance service. Try again in a moment."; }
    };
    // Auto-poll every 15s so an incoming transfer finishes the flow hands-free.
    const iv = setInterval(async () => {
      if (closed) return;
      try {
        const b = await fetchUsdcBalance(addr);
        if (opts.needUsd && Number(b.balanceUsd) >= Number(opts.needUsd)) {
          status.textContent = "Received — resuming your checkout…";
          setTimeout(() => done(true), 500);
        }
      } catch { /* transient */ }
    }, 15000);
  });
}

// Checkout gate: ensure the wallet holds at least needUsd; if not, run the
// top-up flow and resolve true when funded (false = user closed / gave up).
export async function ensureFunds(addr, needUsd) {
  try {
    const b = await fetchUsdcBalance(addr);
    if (Number(b.balanceUsd) >= Number(needUsd)) return true;
  } catch { /* can't verify balance — let the wallet try the transfer anyway */ return true; }
  return await openTopUpModal({ needUsd });
}
