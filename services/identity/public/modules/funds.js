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
import { api, msg, checkoutStatusClose } from "./helpers.js?v={{BUILD_STAMP}}";
import { state } from "./state.js?v={{BUILD_STAMP}}";

const PILL_ID = "funds-pill";
let lastKnown = null; // { balanceUsd, address }

export async function fetchUsdcBalance(addr) {
  const r = await fetch(api("/api/wallet/usdc-balance?address=" + addr));
  if (!r.ok) throw new Error((await r.text()) || "balance lookup failed");
  const j = await r.json();
  lastKnown = { balanceUsd: j.balanceUsd, address: j.address, onramp: j.onramp };
  return lastKnown;
}

let pillPollAddr = null, pillPollTimer = null;
// Realtime: the pill re-reads the chain every 30s while the tab is open,
// so what you see always matches the chain (a fresh deposit shows up
// without a reload). Cheap: one public-RPC balance read per half-minute.
export function refreshFundsPill(addr) {
  const pill = document.getElementById(PILL_ID);
  if (!pill) return;
  if (!addr) { pill.style.display = "none"; if (pillPollTimer) { clearInterval(pillPollTimer); pillPollTimer = null; } return; }
  pill.style.display = "";
  pill.textContent = "…";
  // Re-arm the live poller for this address (wallet switches restart it)
  if (pillPollAddr !== addr) {
    pillPollAddr = addr;
    if (pillPollTimer) clearInterval(pillPollTimer);
    pillPollTimer = setInterval(() => {
      // silent refresh: keep the hover-card wiring intact by only updating
      // when the number actually changed
      fetchUsdcBalance(pillPollAddr).then((b) => {
        const cur = document.getElementById(PILL_ID);
        if (!cur) return;
        const m = cur.innerHTML.match(/\$([\d.]+)/);
        if (m && m[1] === b.balanceUsd) return;
        refreshFundsPill(pillPollAddr);
      }).catch(() => {});
    }, 30000);
  }
  fetchUsdcBalance(addr)
    .then((b) => {
      // Dollars-first: the number IS the message ("$12.50" reads as money
      // instantly; "12.50 USDC" makes people stop and wonder what USDC is).
      // The ⓘ beside it carries the honesty on demand instead of upfront.
      pill.innerHTML = `Balance $${b.balanceUsd} <span id="funds-info" role="button" tabindex="0"
        style="opacity:.6;font-size:.7em;border:1px solid var(--border);border-radius:50%;padding:0 .28em;cursor:help;vertical-align:.08em"
        title="Held as USDC, a digital dollar (1 USDC = $1)">i</span>`;
      const info = pill.querySelector("#funds-info");
      // Themed hover-card (matches themedConfirm vocabulary): appears on
      // hover for pointer users, tap for touch. No browser alert() — that
      // breaks the "just a normal app" illusion we're working to keep.
      let card = null, hideTimer = null;
      const hide = () => { card?.remove(); card = null; };
      const show = () => {
        hideTimer && clearTimeout(hideTimer);
        hide();
        card = document.createElement("div");
        card.id = "funds-info-card";
        card.setAttribute("role", "tooltip");
        card.style.cssText = "position:fixed;z-index:999;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:.85rem 1rem;max-width:17rem;font-size:.82rem;line-height:1.5;box-shadow:0 12px 40px rgba(0,0,0,.3)";
        card.innerHTML = `Your balance is held as <b>USDC</b> — a digital dollar, always worth exactly <b>$1</b>.<br><span style="color:var(--soft)">It is not a bank account, so it is not FDIC insured.</span>`;
        document.body.appendChild(card);
        // Viewport-anchored (fixed) to the ⓘ's own rect
        const r = info.getBoundingClientRect();
        card.style.left = Math.max(8, r.right + 8) + "px";
        card.style.top = Math.min(r.bottom + 8, window.innerHeight - 110) + "px";
      };
      info.onmouseenter = show;
      info.onmouseleave = () => { hideTimer = setTimeout(hide, 160); };
      info.onclick = (e) => { e.stopPropagation(); card ? hide() : show(); };
      info.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); card ? hide() : show(); } };
      // Hide when scrolling/resizing (stale anchor)
      window.addEventListener("scroll", hide, { passive: true });
      pill.title = "Click to top up";
    })
    .catch(() => { pill.textContent = "$—"; pill.title = "Balance unavailable"; });
}

// Top-up modal. Returns a promise resolving true when toppedUpSufficient.
// opts: { needUsd, onPoll } — needUsd shows the shortfall explicitly.
export function openTopUpModal(opts = {}) {
  // The modal IS the checkout status now: kill any lingering checkout
  // panel ("Connect your wallet…") so it doesn't zombie beneath this.
  try { checkoutStatusClose(); } catch {}
  document.getElementById("tu-modal")?.remove();
  const addr = state.walletAddr;
  const bg = document.createElement("div");
  bg.id = "tu-modal";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.55);display:flex;align-items:center;justify-content:center;z-index:9997;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1.8rem 1.9rem;width:min(30rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.3);text-align:center">
      <div style="font-weight:600;font-size:1.15rem;margin-bottom:.4rem">Top up your balance</div>
      <p style="color:var(--soft);font-size:.88rem;line-height:1.5;margin:0 0 1rem" id="tu-sub">
        ${opts.needUsd
          ? "You need <b>$" + Number(opts.needUsd).toFixed(2) + "</b> more to complete this purchase."
          : "Balance is held as a digital dollar — always worth exactly $1."}
        <div style="font-size:.78rem;color:var(--ink-soft,#666);margin-top:.35rem">
          Balance shows spendable funds in your wallet — funds in yield or staking positions
          don't count until withdrawn.
        </div>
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

  // Ask the server proxy for a single-use hosted Onramp session URL.
  // Requires the frehold-buy:v1::onramp:<dayWindow> signature (money-action
  // auth); invisible wallets sign silently, external wallets get a prompt.
  async function requestOnrampSession(addr, needUsd) {
    try {
      if (!state.provider) return { error: "Connect a wallet to top up." };
      // Fee buffer: Coinbase's card fee comes out of the fiat amount, so a
      // preset of exactly the shortfall lands short and stalls the poller.
      // Pad ~6% (covers typical ~2-5% card fees with margin) + $1 floor.
      const raw = Math.ceil(Number(needUsd || 25));
      const padded = Math.max(raw + 1, Math.ceil(raw * 1.06 * 100) / 100);
      // CDP-review challenge protocol: ask the server for a single-use
      // challenge bound to THIS wallet + amount (5-min expiry), then sign
      // exactly that message. Replay/wallet-swap/amount-tamper all die here.
      const cr = await fetch(api("/api/onramp/challenge"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: addr, fiatAmount: padded }),
      });
      const cj = await cr.json().catch(() => ({}));
      if (!cr.ok) return { error: cj.error ?? "Couldn't start a secure top-up request." };
      const m = cj.msg;
      let sig = null;
      // External wallets (Tangem/injected): the request is IN THEIR APP
      // right now — say so in the modal before the hang, and give it a
      // hard 60s ceiling so an ignored prompt expires visibly.
      const needsAction = !(state.invisible && state.provider);
      if (needsAction) {
        const banner = document.querySelector("#tu-card-note");
        if (banner) banner.textContent = "Check your wallet app (Tangem) — a signature request is waiting there now.";
      }
      sig = await Promise.race([
        state.provider.request({ method: "personal_sign", params: [m, addr] }).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 60000)),
      ]);
      if (!sig) return { error: "Signature request expired or declined — tap Add money with card to try again." };
      const r = await fetch(api("/api/onramp/session"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ walletAddress: addr, fiatAmount: padded, sig, challengeId: cj.challengeId }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { error: j.error ?? "Onramp unavailable right now." };
      return { url: j.onrampUrl };
    } catch (e) { return { error: e?.message ?? "Onramp session failed." }; }
  }

  // Event delegation: render() swaps innerHTML, which would orphan any
  // direct onclick binding — delegate from the parent so the button works
  // no matter how many times the body re-renders.
  const render = (b) => {
    if (b?.onramp?.url) {
      body.innerHTML = `
        <a href="${b.onramp.url}" target="_blank" rel="noopener"
           style="display:block;padding:.8rem;border:1px solid var(--accent);border-radius:10px;color:var(--accent);font-weight:600;text-decoration:none">
          Add money with your card — ${(b.onramp.provider ?? "your provider")} converts it automatically</a>
        <p style="color:var(--soft);font-size:.8rem;margin-top:.6rem">A one-time identity check (similar to verifying a PayPal account — most buyers finish in about five minutes), then a quick top-up with your saved card whenever your balance runs low.</p>`;
    } else {
      const cardBtn = `
        <button id="tu-card" style="font:inherit;width:100%;margin-bottom:.9rem;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:10px;padding:.7rem 1rem;cursor:pointer;font-weight:600">Add money with card</button>
        <div id="tu-card-note" style="font-size:.75rem;color:var(--soft);margin:-.4rem 0 .8rem"></div>`;
      body.innerHTML = cardBtn + `
        <p style="font-size:.85rem;margin:0 0 .6rem">Or send funds (USDC on Polygon) to your wallet:</p>
        <div style="font-family:ui-monospace,monospace;font-size:.78rem;background:var(--paper);border:1px solid var(--border);border-radius:8px;padding:.6rem;word-break:break-all;cursor:pointer" title="Click to copy" onclick="navigator.clipboard.writeText('${addr}');this.nextElementSibling.textContent='Copied ✓'">
          ${addr}</div>
        <div style="font-size:.75rem;color:var(--soft);margin-top:.3rem">Click the address to copy it. Works from any exchange or wallet — the transfer arrives as USDC on Polygon.</div>`;
    }
  };

  render(lastKnown);
  // Delegated click: bind once on #tu-body (persists across innerHTML swaps
  // by render()), so the card button works even after the async balance
  // fetch re-renders the modal a moment later.
  body.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("#tu-card");
    if (!btn) return;
    const note = body.querySelector("#tu-card-note");
    if (note) note.textContent = "Asking Coinbase Onramp for a secure checkout link…";
    btn.disabled = true; // prevent double-click storm while awaiting
    // POPUP-BLOCKER FIX (CDP review blocker): open the tab SYNCHRONOUSLY in
    // the user-gesture call stack — after the wallet signature + network
    // round-trips below, browsers no longer treat window.open as a direct
    // user gesture and silently discard the popup (the "Opening Coinbase…"
    // message showed but pay.coinbase.com never loaded). Placeholder tab
    // shows a local loading page, then navigates to the real session URL.
    const stub = `<!doctype html><meta charset="utf-8"><title>Opening Coinbase…</title>
      <body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#0b0a12;color:#eee">
      <div style="text-align:center"><div style="font-size:1.2rem;margin-bottom:.5rem">Opening Coinbase…</div>
      <div style="color:#999;font-size:.85rem">Creating your secure checkout session.</div></div></body>`;
    const tab = window.open("", "_blank");
    if (tab) tab.document.write(stub);
    const res = await requestOnrampSession(addr, opts.needUsd);
    btn.disabled = false;
    const errEl = body.querySelector("#tu-card-note");
    if (res.error) {
      if (tab) tab.close(); // nothing to show — give the tab back
      if (errEl) { errEl.textContent = res.error; errEl.style.color = "#b00"; }
      console.warn("[onramp]", res.error);
      return;
    }
    if (errEl) errEl.textContent = "Opening Coinbase — complete your card payment there; funds land in your balance automatically.";
    if (tab) tab.location.href = res.url;
    else window.open(res.url, "_blank", "noopener"); // fallback: some browsers/policies
  });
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
