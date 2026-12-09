// Account-synced follows: server is source of truth, localStorage is cache.
// Invisible wallets derive the same address on every device (email+PIN), so
// following on your phone shows up on your laptop. Wallet users sync by
// their connected address. Writes are signed (recovered server-side).
import { state } from "./state.js?v={{BUILD_STAMP}}";
import { getFollows, saveFollowsCache, api} from "./helpers.js?v={{BUILD_STAMP}}";
import { msg } from "./helpers.js?v={{BUILD_STAMP}}";

export function myAddress() {
  return (state.walletAddr || "").toLowerCase();
}

// Merge server follows into the local cache (union; server wins on name).
export async function hydrateFollows() {
  const addr = myAddress();
  if (!addr) return;
  try {
    const r = await fetch(api("/api/follows/" + addr));
    if (!r.ok) return;
    const { follows } = await r.json();
    const local = getFollows();
    for (const [a, name] of Object.entries(follows || {})) {
      local[a] = local[a] ?? name ?? null;
    }
    saveFollowsCache(local);
  } catch { /* offline -> local cache still works */ }
}

// Signed follow/unfollow. Falls back to local-only if no signer available.
export async function toggleFollowSync(creatorAddr, name) {
  const addr = myAddress();
  const creator = creatorAddr.toLowerCase();
  const local = getFollows();
  const action = local[creator] ? "unfollow" : "follow";
  const provider = state.provider;
  if (!addr || !provider) { // signed-out: local-only, as before
    if (action === "follow") local[creator] = name ?? null;
    else delete local[creator];
    saveFollowsCache(local);
    return action;
  }
  const hr = Math.floor(Date.now() / 3_600_000);
  const message = "frehold-follows:v1:" + action + ":" + creator + ":" + hr;
  try {
    const sig = await provider.request({
      method: "personal_sign", params: [message, addr],
    });
    const r = await fetch(api("/api/follows/" + addr), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sig, message, action, follow: creator, name }),
    });
    if (!r.ok) throw new Error(await r.text());
    const { follows } = await r.json();
    saveFollowsCache(follows);
  } catch (e) {
    msg("Follow saved on this device only (couldn't sync: " + e.message + ")");
    if (action === "follow") local[creator] = name ?? null;
    else delete local[creator];
    saveFollowsCache(local);
  }
  return action;
}

// ---- Creator earnings (dashboard Royalties tab) ----
export async function loadEarnings() {
  const addr = myAddress();
  const provider = state.provider;
  if (!addr || !provider) { alert("Sign in to view earnings."); return; }
  const day = new Date().toISOString().slice(0, 10);
  const message = "frehold-earnings:v1:" + addr.toLowerCase() + ":" + day;
  const sig = await provider.request({
    method: "personal_sign", params: [message, addr],
  });
  const r = await fetch(api("/api/creator/earnings"), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: addr, sig, message }),
  });
  if (!r.ok) throw new Error(await r.text());
  const j = await r.json();
  const box = document.getElementById("earnings-box");
  if (!box) return;
  // Fill overview stat tiles if present.
  const s1 = document.getElementById("ov-sales");
  if (s1) {
    s1.textContent = j.sales;
    document.getElementById("ov-earned").textContent = j.netUsdc;
    const chart = document.getElementById("ov-chart");
    if (chart && j.daily) chart.innerHTML = j.daily.map(function (d) {
      const h = Math.max(3, Math.min(56, d.sales === 0 ? 3 : 8 + d.sales * 7));
      return '<div class="spark' + (d.sales === 0 ? " zero" : "") + '" title="' + d.day +
        " · " + d.sales + " sale(s) · $" + d.usdc + '" style="height:' + h + 'px"></div>';
    }).join("");
    const bt = document.getElementById("ov-bytitle");
    if (bt && j.byTitle) bt.innerHTML = j.byTitle.map(function (t) {
      return "<div class='meta'><b>" + esc(t.title) + "</b>" +
        "<span>" + t.sales + " · $" + t.usdc + "</span></div>";
    }).join("");
  }
  box.innerHTML =
    "<div class=\"label\" style=\"margin:1rem 0 .4rem\">Royalties</div>" +
    "<table class=\"earn-table\"><tbody>" +
    "<tr><td>Sales</td><td>" + j.sales + "</td></tr>" +
    "<tr><td>Gross</td><td>$" + j.grossUsdc + " USDC</td></tr>" +
    "<tr><td>Platform fee</td><td>$" + j.feeUsdc + "</td></tr>" +
    "<tr><td><b>Your earnings</b></td><td><b>$" + j.netUsdc + " USDC</b>. " +
      "already in your wallet, paid at the moment of each sale.</td></tr>" +
    "</tbody></table>" +
    (j.recent.length
      ? "<div class=\"label\" style=\"margin:1rem 0 .4rem\">Recent sales</div>" +
        j.recent.map(function (s) {
          return "<div class=\"meta\"><b>" + (s.title || "?") + "</b>" +
            "<span>$" + s.priceUsd + " · " +
            (s.txHash
              ? ('<a href="https://polygonscan.com/tx/' + s.txHash + '" target="_blank">view on registry</a>')
              : "pending") + "</span></div>";
        }).join("")
      : "<p class=\"hint\" style=\"margin-top:.8rem\">No sales yet.</p>") +
    (j.byTitle && j.byTitle.length
      ? "<div class=\"label\" style=\"margin:1rem 0 .4rem\">By title</div>" +
        j.byTitle.map(function (t) {
          return "<div class=\"meta\"><b>" + esc(t.title) + "</b>" +
            "<span>" + t.sales + " sale" + (t.sales === 1 ? "" : "s") +
            " · $" + t.usdc + " USDC</span></div>";
        }).join("")
      : "") +
    (j.daily
      ? "<div class=\"label\" style=\"margin:1rem 0 .4rem\">Last 14 days</div>" +
        '<div style="display:flex;gap:2px;align-items:flex-end;height:40px">' +
        j.daily.map(function (d) {
          const h = Math.min(40, d.sales === 0 ? 2 : 6 + d.sales * 6);
          return '<div title="' + d.day + ': ' + d.sales + ' sale(s), $' + d.usdc +
            '" style="flex:1;background:var(--ink);opacity:' +
            (d.sales === 0 ? "0.15" : "0.8") + ';height:' + h + 'px"></div>';
        }).join("") + "</div>"
      : "");
}

// ---- Creator self-service: profile, reprice, collections ------------------
function esc(t) {
  return String(t ?? "").replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// ---- Creator session proof: one wallet signature per half day ---------------
// Mirrors the buyer library unlock's trust model. acquireSession() pops the
// wallet ONCE; the proof (signed expiry timestamp) is cached in localStorage
// keyed by wallet, and every signed call attaches it. Server accepts either.
const SESSION_MS = 12 * 60 * 60 * 1000;
function loadSessionProofCache(addr) {
  try {
    const p = JSON.parse(localStorage.getItem("frehold.creatorSession"));
    if (p && p.addr === addr.toLowerCase() && p.until > Date.now()) return p;
  } catch {}
  return null;
}
export async function acquireSession(addr) {
  const provider = state.provider;
  if (!provider) return null;
  const cached = loadSessionProofCache(addr);
  if (cached) return cached;
  // freshness headroom: demand a new proof when <10 min remains, so an upload
  // doesn't die mid-session.
  const msg = "frehold-session:v1:" + addr.toLowerCase() + ":" + (Date.now() + SESSION_MS);
  try {
    const sig = await provider.request({ method: "personal_sign", params: [msg, addr] });
    const proof = { addr: addr.toLowerCase(), until: Date.now() + SESSION_MS, sig, msg };
    localStorage.setItem("frehold.creatorSession", JSON.stringify(proof));
    return proof;
  } catch { return null; } // user declined -> fall back to per-action signing
}

export async function signedCall(path, body) {
  const addr = myAddress();
  const provider = state.provider;
  if (!addr || !provider) { alert("Sign in first."); throw new Error("signed out"); }
  // Try the session route FIRST (silent), fall back to per-action sign.
  const sess = await acquireSession(addr);
  const message = body.__messagePrefix + addr.toLowerCase() + ":" + body.__win;
  const sig = sess
    ? "" // action message unused on session path; server checks proof instead
    : await provider.request({
      method: "personal_sign", params: [message, addr] });
  const payload = { wallet: addr, sig, message, ...body };
  if (sess) { payload.sessionSig = sess.sig; payload.sessionMsg = sess.msg; }
  const r = await fetch(api(path), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

export async function saveProfile(name, tagline) {
  const dayWin = Math.floor(Date.now() / 86_400_000);
  const j = await signedCall("/api/creator/profile",
    { __messagePrefix: "frehold-profile:v1:", __win: dayWin, name, tagline });
  msg("Saved. Your public page is updated.");
  return j;
}

export async function repriceTitle(titleId, priceUsd) {
  const dayWin = Math.floor(Date.now() / 86_400_000);
  const j = await signedCall("/api/creator/reprice",
    { __messagePrefix: "frehold-reprice:v1:", __win: dayWin, titleId, priceUsd });
  msg("Price updated.");
  return j;
}

export async function renameTitle(titleId, title) {
  const dayWin = Math.floor(Date.now() / 86_400_000);
  const j = await signedCall("/api/creator/rename",
    { __messagePrefix: "frehold-rename:v1:", __win: dayWin, titleId, title });
  msg(`Renamed to "${title}".`);
  return j;
}

export async function saveCollection(name, blurb, titleIds, bundlePct, id) {
  const hourWin = Math.floor(Date.now() / 3_600_000);
  const j = await signedCall("/api/creator/collection",
    { __messagePrefix: "frehold-collection:v1:", __win: hourWin,
      name, blurb, titleIds, bundlePct, id });
  msg("Collection saved.");
  return j;
}
