// Entrypoint: wire everything to window (inline onclicks need these), restore
// the previous session, and land on the store.
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { msg, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { show, renderCreatorPage } from "./views.js?v={{BUILD_STAMP}}";
import {
  openWalletModal, closeWalletModal, connectWC, restoreWallet,
  showEmailDoor, emailDoorGo,
} from "./wallet.js?v={{BUILD_STAMP}}";
import { buy } from "./buy.js?v={{BUILD_STAMP}}";
import { buyWithPayment } from "./payments.js?v={{BUILD_STAMP}}";
import { toggleFollow } from "./helpers.js?v={{BUILD_STAMP}}"; // local fallback
import { toggleFollowSync, hydrateFollows, loadEarnings } from "./followsync.js?v={{BUILD_STAMP}}";
import { read, renderLibraryAsync } from "./read.js?v={{BUILD_STAMP}}";
import { lockLibrary, unlockLibrary } from "./lock.js?v={{BUILD_STAMP}}";
import { exportKeys, importKeys } from "./keys.js?v={{BUILD_STAMP}}";
import { publishTitle } from "./publish.js?v={{BUILD_STAMP}}";
import { startStudioTour } from "./tutorial.js?v={{BUILD_STAMP}}";
window.startStudioTour = startStudioTour;
import { downloadReceipt } from "./views.js?v={{BUILD_STAMP}}";

// Theme: applied at the earliest moment so there is no flash of wrong colors.
(function applyTheme() {
  const t = localStorage.getItem("frehold.theme");
  if (t) document.documentElement.setAttribute("data-theme", t);
})();

// WalletConnect project id — substituted at serve time by the identity service
window.WC_PROJECT_ID = "{{WC_PROJECT_ID}}";

// legacy inline onclick compatibility
window.show = show;
window.openWalletModal = openWalletModal;
window.closeWalletModal = closeWalletModal;
window.connectWC = connectWC;
window.showEmailDoor = showEmailDoor;
window.emailDoorGo = emailDoorGo;
window.buy = buyWithPayment; // Lane 1 USDC checkout
window.read = read;
window.renderLibraryAsync = renderLibraryAsync;
window.lockLibrary = lockLibrary;
window.unlockLibrary = unlockLibrary;
window.exportKeys = exportKeys;
window.importKeys = importKeys;
window.publishTitle = publishTitle;
window.toggleFollow = async (addr, name) => {
  // FIX (blank page, auditor-verified): the follow itself works; the old
  // re-render passed the creator's ADDRESS to show(), which expects a view
  // name — getElementById("view-0x…") → null → threw after stripping .active
  // from every view → blank page. Re-render the creator page in place.
  await toggleFollowSync(addr, name);
  const m = location.hash.match(/^#\/creator\/(0x[0-9a-fA-F]{40})$/);
  if (m) { renderCreatorPage(m[1]); return; }
  show("store");
};
window.PENDING_FILE = null;
window.downloadReceipt = (i) =>
  downloadReceipt(JSON.parse(localStorage.getItem("frehold.library"))[i]);

restoreWallet();
// Sync follows to the account (server merges over local cache).
setTimeout(() => hydrateFollows().catch(() => {}), 1500);

// Feature flags: unhide opt-in surfaces (resale marketplace ships dark).
try {
  const f = await (await fetch(api("/api/features"))).json();
  if (f.marketplace) {
    const nb = document.getElementById("nav-market");
    if (nb) nb.style.display = "";
  }
} catch { /* flags unreachable -> keep everything hidden */ }

// Hash routing: #/creator/<address> = public creator page.
window.routeCreator = () => {
  const h = decodeURIComponent(location.hash || "");
  const mm = h.match(/^#\/creator\/(0x[0-9a-fA-F]{40})$/);
  if (mm) renderCreatorPage(mm[1]);
};
addEventListener("hashchange", window.routeCreator);
window.routeCreator();
window.loadEarnings = loadEarnings;
// Expose for dashboard "View public page" buttons. Renders directly so repeat
// clicks work (setting an identical hash fires no hashchange), and tolerates
// being called while already on the page.
window.creatorPage = (addr) => {
  const target = "#/creator/" + addr;
  if (location.hash === target) renderCreatorPage(addr); // same hash: no event, render manually
  else location.hash = target;                             // new hash: hashchange renders
};
// Leaving the creator page (e.g. "Back to the store") clears the route so the
// next creator-page click isn't swallowed as a duplicate hash.
const _show = window.show;
window.show = (name) => {
  if (name !== "creator" && /^#\/creator\//.test(location.hash || ""))
    history.replaceState(null, "", location.pathname + location.search);
  _show(name);
};

// Deep-link guard: if the URL points at a creator page, routeCreator()
// above has already rendered it — showing the store here would paint over
// it (and its clear-hash wrapper would wipe the link the visitor came for).
if (!/^#\/creator\//.test(decodeURIComponent(location.hash || ""))) show("store");


// ------------------------------------------------------------------ ---------
// Update notifier: after a deploy, ArNS TTL (60s) serves new bytes within
// about a minute. Open tabs poll /version.txt (cache-busted) every 60s and
// compare against the build they booted with (window.FREHOLD_BUILD). Two
// consecutive differing reads (gateway flap safety) -> gentle toast asking
// for a refresh. Never auto-reloads: an open reader mid-book must not have
// the page yanked from under them.
(function updateNotifier() {
  const myBuild = window.FREHOLD_BUILD;
  if (!myBuild) return; // unserved/local context
  // Static surfaces (Arweave manifests) never implement /version.txt: it is
  // a server-route on Fly only. A missing file must exit quietly BEFORE the
  // error-level console noise: `r.status === 404` means "surface doesn't
  // offer version polling" (checked once, then the poller shuts off), not a
  // network failure. Without this, every 60s poll on the Arweave surface
  // logged a 404 error line per open tab.
  let absent = false;
  let differing = 0;
  const tick = async () => {
    if (absent) return;
    try {
      const r = await fetch("/version.txt?t=" + Date.now(), { cache: "no-store" });
      if (r.status === 404) { absent = true; return; } // static surface: stop polling
      if (!r.ok) return;
      const live = (await r.text()).trim();
      if (!live || live === myBuild) { differing = 0; return; }
      if (++differing < 2) return; // require two consecutive differing polls
      differing = 0;
      if (document.getElementById("upd-note")) return; // already showing
      const el = document.createElement("div");
      el.id = "upd-note";
      el.style.cssText = "position:fixed;bottom:1rem;left:50%;transform:translateX(-50%);"
        + "z-index:140;background:var(--surface,#fff);color:var(--ink,#16131c);"
        + "border:1px solid var(--border,#e7e3ee);border-radius:12px;padding:.7rem 1.1rem;"
        + "font:inherit;font-size:.85rem;box-shadow:0 6px 24px rgba(20,15,40,.14);"
        + "display:flex;gap:.8rem;align-items:center;max-width:92vw";
      el.innerHTML = '<span>An updated version of Frehold is ready.</span>'
        + '<button style="font:inherit;font-weight:600;background:var(--accent,#5b46e0);'
        + 'color:#fff;border:none;border-radius:8px;padding:.4rem .9rem;cursor:pointer">Refresh</button>'
        + '<button title="Dismiss" style="font:inherit;background:none;border:none;cursor:pointer;'
        + 'color:var(--soft,#7a7488);padding:.2rem">✕</button>';
      const [go, dismiss] = el.querySelectorAll("button");
      go.onclick = () => location.reload();
      dismiss.onclick = () => el.remove();
      document.body.appendChild(el);
    } catch { /* offline / transient: try again next tick */ }
  };
  setInterval(tick, 60_000);
  setTimeout(tick, 15_000); // quick first check so fresh-ish tabs learn fast
})();
