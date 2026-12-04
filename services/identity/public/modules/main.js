// Entrypoint: wire everything to window (inline onclicks need these), restore
// the previous session, and land on the store.
import { state } from "./state.js";
import { msg, api} from "./helpers.js";
import { show, renderCreatorPage } from "./views.js";
import {
  openWalletModal, closeWalletModal, connectWC, restoreWallet,
  showEmailDoor, emailDoorGo,
} from "./wallet.js";
import { buy } from "./buy.js";
import { buyWithPayment } from "./payments.js";
import { toggleFollow } from "./helpers.js"; // local fallback
import { toggleFollowSync, hydrateFollows, loadEarnings } from "./followsync.js";
import { read, renderLibraryAsync } from "./read.js";
import { lockLibrary, unlockLibrary } from "./lock.js";
import { exportKeys, importKeys } from "./keys.js";
import { publishTitle } from "./publish.js";
import { startStudioTour } from "./tutorial.js";
window.startStudioTour = startStudioTour;
import { downloadReceipt } from "./views.js";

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
  const a = await toggleFollowSync(addr, name);
  show(location.hash.match(/^#\/creator\//) ? location.hash.slice(location.hash.lastIndexOf("/") + 1) : "store");
  // re-render current view keeps creator-page Follow button in sync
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
// Expose for dashboard "View public page" buttons.
window.creatorPage = (addr) => { location.hash = "#/creator/" + addr; };

show("store");
