// Account-synced follows: server is source of truth, localStorage is cache.
// Invisible wallets derive the same address on every device (email+PIN), so
// following on your phone shows up on your laptop. Wallet users sync by
// their connected address. Writes are signed (recovered server-side).
import { state } from "./state.js";
import { getFollows, saveFollowsCache } from "./helpers.js";
import { msg } from "./helpers.js";

export function myAddress() {
  return (state.walletAddr || "").toLowerCase();
}

// Merge server follows into the local cache (union; server wins on name).
export async function hydrateFollows() {
  const addr = myAddress();
  if (!addr) return;
  try {
    const r = await fetch("/api/follows/" + addr);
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
    const r = await fetch("/api/follows/" + addr, {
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
  const r = await fetch("/api/creator/earnings", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: addr, sig, message }),
  });
  if (!r.ok) throw new Error(await r.text());
  const j = await r.json();
  const box = document.getElementById("earnings-box");
  if (!box) return;
  box.innerHTML =
    "<div class=\"label\" style=\"margin:1rem 0 .4rem\">Royalties</div>" +
    "<table class=\"earn-table\"><tbody>" +
    "<tr><td>Sales</td><td>" + j.sales + "</td></tr>" +
    "<tr><td>Gross</td><td>$" + j.grossUsdc + " USDC</td></tr>" +
    "<tr><td>Platform fee</td><td>$" + j.feeUsdc + "</td></tr>" +
    "<tr><td><b>Your earnings</b></td><td><b>$" + j.netUsdc + " USDC</b> — " +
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
      : "<p class=\"hint\" style=\"margin-top:.8rem\">No sales yet.</p>");
}
