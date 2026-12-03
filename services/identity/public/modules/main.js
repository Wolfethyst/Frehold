// Entrypoint: wire everything to window (inline onclicks need these), restore
// the previous session, and land on the store.
import { state } from "./state.js";
import { msg } from "./helpers.js";
import { show } from "./views.js";
import {
  openWalletModal, closeWalletModal, connectWC, restoreWallet,
  showEmailDoor, emailDoorGo,
} from "./wallet.js";
import { buy } from "./buy.js";
import { toggleFollow } from "./helpers.js";
import { read, renderLibraryAsync } from "./read.js";
import { lockLibrary, unlockLibrary } from "./lock.js";
import { exportKeys, importKeys } from "./keys.js";
import { publishTitle } from "./publish.js";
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
window.buy = buy;
window.read = read;
window.renderLibraryAsync = renderLibraryAsync;
window.lockLibrary = lockLibrary;
window.unlockLibrary = unlockLibrary;
window.exportKeys = exportKeys;
window.importKeys = importKeys;
window.publishTitle = publishTitle;
window.toggleFollow = (addr, name) => { toggleFollow(addr, name); show("store"); };
window.PENDING_FILE = null;
window.downloadReceipt = (i) =>
  downloadReceipt(JSON.parse(localStorage.getItem("frehold.library"))[i]);

restoreWallet();

// Feature flags: unhide opt-in surfaces (resale marketplace ships dark).
try {
  const f = await (await fetch("/api/features")).json();
  if (f.marketplace) {
    const nb = document.getElementById("nav-market");
    if (nb) nb.style.display = "";
  }
} catch { /* flags unreachable -> keep everything hidden */ }

show("store");
