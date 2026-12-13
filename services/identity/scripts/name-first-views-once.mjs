// One-shot part 2: views.js display-site conversions only.
// Run once, then delete.
import { readFileSync, writeFileSync } from 'node:fs';
const VP = 'public/modules/views.js';
let v = readFileSync(VP, 'utf8');

// import displayName
const impOld = 'import { msg, api, themedPrompt, escapeHtml as eh, getFollows, isFollowing, initial, coverStyle, toggleFollow, themedConfirm } from "./helpers.js?v={{BUILD_STAMP}}";';
if (!v.includes(impOld)) throw new Error('anchor helpers import not found');
v = v.replace(impOld, 'import { msg, api, themedPrompt, escapeHtml as eh, getFollows, isFollowing, initial, coverStyle, toggleFollow, themedConfirm, displayName } from "./helpers.js?v={{BUILD_STAMP}}";');

// 1. Following-tab chips: name guaranteed
const chipsOld = "  const chips = followAddrs.map((a) =>\n    '<span class=\"chip\"><a href=\"#/creator/' + a + '\">' +\n    escapeHtml(follows[a]?.name ?? a.slice(0, 10) + \"\u2026\") + \"</a></span>\").join(\"\");";
if (!v.includes(chipsOld)) throw new Error('anchor chips not found');
const chipsNew = "  const chips = followAddrs.map((a) =>\n    '<span class=\"chip\"><a href=\"#/creator/' + a + '\" data-namefor=\"' + a + '\">' +\n    escapeHtml(follows[a]?.name ?? \"\u2026\") + \"</a></span>\").join(\"\");";
v = v.replace(chipsOld, chipsNew);
const afterChips = '  el.innerHTML += `<div class="label">Creators</div><div class="followchips">` + chips + `</div>`;';
if (!v.includes(afterChips)) throw new Error('anchor afterChips not found');
const fill = `
  // Async name fill for followed creators whose names aren't in the local
  // follow cache — never display an address.
  (async () => {
    for (const a of followAddrs) {
      if (follows[a]?.name) continue;
      const nm = await displayName(a);
      const link = el.querySelector('[data-namefor="' + a + '"]');
      if (link) link.textContent = nm ?? "Unnamed creator";
    }
  })();`;
v = v.replace(afterChips, afterChips + fill);

// 2. Search results fallback
const srOld = '            const shown = escapeHtml(x.name ?? x.address.slice(0, 10) + "\u2026");';
if (!v.includes(srOld)) throw new Error('anchor searchShown not found');
v = v.replace(srOld, '            const shown = escapeHtml(x.name ?? "Unnamed creator");');

// 3. Card bylines
const byOld = '${t.creatorName ?? t.creatorAddress.slice(0, 10) + "\u2026"}';
if (!v.includes(byOld)) throw new Error('anchor byline not found');
v = v.replace(byOld, '${t.creatorName ?? "Unnamed creator"}');

// 4. Creator page heading fallback
const cpOld = '  const name = data.name || addr.slice(0, 10) + "\u2026" + addr.slice(-6);';
if (!v.includes(cpOld)) throw new Error('anchor creatorPageName not found');
v = v.replace(cpOld, '  const name = data.name || "Unnamed creator";');

// 5. Dead acct-follows block removal
const flStart = v.indexOf('  const fl = Object.entries(getFollows());');
if (flStart !== -1) {
  const segFrom = v.slice(flStart);
  const elseIdx = segFrom.indexOf(': `<span class="hint">');
  if (elseIdx === -1) throw new Error('dead-code else branch not found');
  const semiIdx = segFrom.indexOf('`;', elseIdx);
  if (semiIdx === -1) throw new Error('dead-code terminator not found');
  const dead = segFrom.slice(0, semiIdx + 2);
  v = v.replace(dead, '  // (follow-chips fill removed: the "Creators you follow" statcard was\n  // replaced by the "Open Following" pointer — the element no longer exists.)');
  console.log('dead acct-follows block removed');
} else console.log('acct-follows already gone');

// 6. Studio pill
const pillOld = '      <span class="pill">${state.walletAddr.slice(0, 6)}\u2026${state.walletAddr.slice(-4)}</span>';
if (!v.includes(pillOld)) throw new Error('anchor pill not found');
v = v.replace(pillOld, '      <span class="pill" id="studio-pill">${state.walletAddr.slice(0, 6)}\u2026${state.walletAddr.slice(-4)}</span>');
const pillWireAnchor = '  // Load tab data (non-blocking)\n  studioOverview();\n  studioTitles();\n  studioCollections();';
if (!v.includes(pillWireAnchor)) throw new Error('anchor pillWire not found');
const pillWire = '\n\n  // Pen name for the studio pill (local first, then server), so the\n  // dashboard shows who you are, not your address.\n  (async () => {\n    let nm = null;\n    try { nm = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null")?.penName ?? null; } catch {}\n    if (!nm) nm = await displayName(state.walletAddr);\n    const pill = document.getElementById("studio-pill");\n    if (pill && nm) pill.textContent = nm;\n  })();';
v = v.replace(pillWireAnchor, pillWireAnchor + pillWire);

writeFileSync(VP, v);
console.log('views.js: all display sites converted');
