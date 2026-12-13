// One-shot: wallet addresses out of the UI (name-first everywhere except
// the account page). Run once, then delete.
import { readFileSync, writeFileSync } from 'node:fs';

// ---------- 1. SERVER: status endpoint returns name too ----------
const SP = 'src/server.ts';
let s = readFileSync(SP, 'utf8');
const stOld = `app.get("/api/creator/status/:wallet", async (c) => {
  const wallet = c.req.param("wallet");
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return c.json({ error: "valid wallet address required" }, 400);
  const authorized = isAuthorizedCreator(wallet, await creatorsList());
  return c.json({ authorized });
});`;
if (!s.includes(stOld)) throw new Error('anchor statusEndpoint not found');
const stNew = `app.get("/api/creator/status/:wallet", async (c) => {
  const wallet = c.req.param("wallet");
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet))
    return c.json({ error: "valid wallet address required" }, 400);
  const authorized = isAuthorizedCreator(wallet, await creatorsList());
  // Name comes along for the ride: it's public (every catalog byline shows
  // it) and the client needs it to keep ADDRESSES out of the UI. creatorMeta
  // is the same source the storefront bylines use.
  const meta = await creatorMeta(wallet);
  return c.json({ authorized, name: meta.name ?? null });
});`;
s = s.replace(stOld, stNew);
writeFileSync(SP, s);
console.log('server: status endpoint now returns name');

// ---------- 2. HELPERS: displayName(addr) with cache ----------
const HP = 'public/modules/helpers.js';
let h = readFileSync(HP, 'utf8');
const nameHelper = `
// Display-name resolver: NEVER show a wallet address in the UI (account page
// excepted). Resolves a creator's pen name from a short-lived sessionStorage
// cache, then the public /api/creator/status/:wallet endpoint (same source as
// store bylines). Returns null when nothing is known — callers use a
// "Unnamed creator"-style fallback, never the address.
const __NAME_CACHE = "__frehold_names";
export async function displayName(addr) {
  const a = (addr ?? "").toLowerCase();
  if (!a) return null;
  try {
    const c = JSON.parse(sessionStorage.getItem(__NAME_CACHE) ?? "{}");
    if (c[a] && Date.now() - c[a].ts < 300_000) return c[a].name ?? null;
  } catch {}
  try {
    const r = await fetch(api("/api/creator/status/" + a));
    if (r.ok) {
      const j = await r.json();
      const nm = j.name ?? null;
      const c = JSON.parse(sessionStorage.getItem(__NAME_CACHE) ?? "{}");
      c[a] = { name: nm, ts: Date.now() };
      sessionStorage.setItem(__NAME_CACHE, JSON.stringify(c));
      return nm;
    }
  } catch {}
  return null;
}
`;
const apiAnchor = h.indexOf('export function api(');
if (apiAnchor === -1) throw new Error('anchor api() not found in helpers');
h = h.slice(0, apiAnchor) + nameHelper + '\n' + h.slice(apiAnchor);
writeFileSync(HP, h);
console.log('helpers: displayName() added');

// ---------- 3. VIEWS: every non-account display site ----------
const VP = 'public/modules/views.js';
let v = readFileSync(VP, 'utf8');

// import displayName
const impOld = `import { msg, api, themedPrompt, escapeHtml as eh, getFollows, isFollowing, initial, coverStyle, toggleFollow, themedConfirm } from "./helpers.js?v={{BUILD_STAMP}}";`;
if (!v.includes(impOld)) throw new Error('anchor helpers import not found');
v = v.replace(impOld, `import { msg, api, themedPrompt, escapeHtml as eh, getFollows, isFollowing, initial, coverStyle, toggleFollow, themedConfirm, displayName } from "./helpers.js?v={{BUILD_STAMP}}";`);

// 3a. Following-tab chips: name guaranteed (fetch missing ones async)
const chipsOld = `  const chips = followAddrs.map((a) =>
    '<span class="chip"><a href="#/creator/' + a + '">' +
    escapeHtml(follows[a]?.name ?? a.slice(0, 10) + "…") + "</a></span>").join("");`;
if (!v.includes(chipsOld)) throw new Error('anchor chips not found');
const chipsNew = `  const chips = followAddrs.map((a) =>
    '<span class="chip"><a href="#/creator/' + a + '" data-namefor="' + a + '">' +
    escapeHtml(follows[a]?.name ?? "…") + "</a></span>").join("");`;
v = v.replace(chipsOld, chipsNew);
const afterChips = `  el.innerHTML += \`<div class="label">Creators</div><div class="followchips">\` + chips + \`</div>\`;`;
if (!v.includes(afterChips)) throw new Error('anchor afterChips not found');
v = v.replace(afterChips, afterChips + `
  // Async name fill for followed creators whose names aren't in the local
  // follow cache — never display an address.
  (async () => {
    for (const a of followAddrs) {
      if (follows[a]?.name) continue;
      const nm = await displayName(a);
      const link = el.querySelector('[data-namefor="' + a + '"]');
      if (link) link.textContent = nm ?? "Unnamed creator";
    }
  })();`);

// 3b. Search results: no address fallback
const srOld = `            const shown = escapeHtml(x.name ?? x.address.slice(0, 10) + "…");`;
if (!v.includes(srOld)) throw new Error('anchor searchShown not found');
v = v.replace(srOld, `            const shown = escapeHtml(x.name ?? "Unnamed creator");`);

// 3c. Card bylines: "Unnamed creator" instead of truncated address
const byOld = `${t.creatorName ?? t.creatorAddress.slice(0, 10) + "…"}`;
if (!v.includes(byOld)) throw new Error('anchor byline not found');
v = v.replace(byOld, `${t.creatorName ?? "Unnamed creator"}`);

// 3d. Creator page heading fallback
const cpOld = `  const name = data.name || addr.slice(0, 10) + "…" + addr.slice(-6);`;
if (!v.includes(cpOld)) throw new Error('anchor creatorPageName not found');
v = v.replace(cpOld, `  const name = data.name || "Unnamed creator";`);

// 3e. Account-tab follow chips: DEAD CODE since the statcard was replaced
// (element no longer exists; unguarded getElementById would throw).
const flOldStart = `  const fl = Object.entries(getFollows());
  document.getElementById("acct-follows").innerHTML = fl.length`;
const flIdx = v.indexOf(flOldStart);
if (flIdx !== -1) {
  // find the end of this statement: the ternary ends with a `;` after the else-template — locate by the next `\n\n` or a sensible boundary
  const segFrom = v.slice(flIdx);
  // The block runs to the first `; ` that closes the outer statement — find `</span>`).join("")` ... safer: cut to the line starting with `    : \`<span class="hint">` and then to its closing backtick-semicolon.
  const elseIdx = segFrom.indexOf(': `<span class="hint">');
  if (elseIdx === -1) throw new Error('dead-code else branch not found');
  const semiIdx = segFrom.indexOf('`;', elseIdx);
  if (semiIdx === -1) throw new Error('dead-code terminator not found');
  const dead = segFrom.slice(0, semiIdx + 2);
  v = v.replace(dead, `  // (follow-chips fill removed: the "Creators you follow" statcard was
  // replaced by the "Open Following" pointer — the element no longer exists.)`);
  console.log('views: dead acct-follows block removed');
} else {
  console.log('views: acct-follows block already gone — skipping');
}

// 3f. Studio pill (dashboard — account-adjacent, allowed to show address,
// but show the pen name whenever we know it)
const pillOld = `      <span class="pill">${state.walletAddr.slice(0, 6)}…${state.walletAddr.slice(-4)}</span>`;
if (!v.includes(pillOld)) throw new Error('anchor pill not found');
v = v.replace(pillOld, `      <span class="pill" id="studio-pill">${state.walletAddr.slice(0, 6)}…${state.walletAddr.slice(-4)}</span>`);
// async upgrade after the studio loads (append to the renderDashboard gate block)
const pillWireAnchor = `  // Load tab data (non-blocking)
  studioOverview();
  studioTitles();
  studioCollections();`;
if (!v.includes(pillWireAnchor)) throw new Error('anchor pillWire not found');
v = v.replace(pillWireAnchor, `  // Load tab data (non-blocking)
  studioOverview();
  studioTitles();
  studioCollections();

  // Pen name for the studio pill (local first, then server), so the
  // dashboard shows who you are, not your address.
  (async () => {
    let nm = null;
    try { nm = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null")?.penName ?? null; } catch {}
    if (!nm) nm = await displayName(state.walletAddr);
    const pill = document.getElementById("studio-pill");
    if (pill && nm) pill.textContent = nm;
  })();`);

writeFileSync(VP, v);
console.log('views: all display sites converted');

// ---------- 4. WALLET.JS: header pill name-first ----------
const WP = 'public/modules/wallet.js';
let wl = readFileSync(WP, 'utf8');
const hdrOld = `  btn.title = "Go to your dashboard";
  btn.textContent = addr.slice(0, 6) + "…" + addr.slice(-4);
  try {
    let name = null;
    const cached = JSON.parse(sessionStorage.getItem(PEN_CACHE) ?? "null");
    if (cached && cached.addr === addr.toLowerCase() && Date.now() - cached.ts < 60000) name = cached.name;
    else {
      const r = await fetch(api("/api/creator/titles/" + addr));
      if (r.ok) {
        const j = await r.json();
        name = j.name ?? null;
        sessionStorage.setItem(PEN_CACHE, JSON.stringify({ addr: addr.toLowerCase(), name, ts: Date.now() }));
      }
    }
    if (name) btn.textContent = name;
  } catch { /* RPC hiccup -> keep the address */ }`;
if (!wl.includes(hdrOld)) throw new Error('anchor headerOld not found');
const hdrNew = `  btn.title = "Go to your dashboard";
  // Storefront posture: NEVER show the address on non-account surfaces.
  // Order: the user's own pen name (email accounts carry it in the
  // session-wallet), then the name cache, then the server, else "You".
  let name = null;
  try { name = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null")?.penName ?? null; } catch {}
  if (!name) {
    try {
      const cached = JSON.parse(sessionStorage.getItem(PEN_CACHE) ?? "null");
      if (cached && cached.addr === addr.toLowerCase() && Date.now() - cached.ts < 60000) name = cached.name;
      else {
        const r = await fetch(api("/api/creator/titles/" + addr));
        if (r.ok) {
          const j = await r.json();
          name = j.name ?? null;
          sessionStorage.setItem(PEN_CACHE, JSON.stringify({ addr: addr.toLowerCase(), name, ts: Date.now() }));
        }
      }
    } catch { /* RPC hiccup -> fall through to fallback */ }
  }
  btn.textContent = name ?? "You";`;
wl = wl.replace(hdrOld, hdrNew);
writeFileSync(WP, wl);
console.log('wallet: header identity is name-first, no address');
