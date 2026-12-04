// View switching + the five views: store, library, account, dashboard.
// Each sub-view lives in its own module; this file only routes.
import { escapeHtml as eh, coverStyle, initial } from "./helpers.js";
import { keypairLocked } from "./lock.js";
import { exportKeys, importKeys } from "./keys.js";
import { getFollows, isFollowing } from "./helpers.js";
import { state, SESSION_PROOF, sessionProofValid } from "./state.js";
import { connectWallet } from "./wallet.js";
import { saveProfile, repriceTitle, saveCollection, myAddress } from "./followsync.js";

export function show(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById("view-" + name).classList.add("active");
  document.querySelectorAll("nav button").forEach((b) => b.classList.remove("on"));
  const nb = document.getElementById("nav-" + name); if (nb) nb.classList.add("on");
  if (name === "store") renderCatalog();
  if (name === "library") renderLibrary();
  if (name === "account") renderAccount();
  if (name === "dashboard") renderDashboard();
  if (name === "market") renderMarket();
}

// ---------- resale marketplace (ships hidden until FREHOLD_MARKETPLACE=1) ----------
export async function renderMarket() {
  const el = document.getElementById("market");
  el.innerHTML = `<h1>Marketplace</h1>
    <p class="sub" style="margin-bottom:1.5rem">Resell titles you own. Sales happen directly between
    owners — verified on-chain, irreversible once confirmed, and Frehold takes nothing.
    Original creators keep their rightsholder share where applicable.</p>
    <div id="market-list"><p class="sub">Loading…</p></div>`;
  try {
    const r = await fetch("/api/market/listings");
    if (!r.ok) throw new Error("listings unavailable");
    const j = await r.json();
    const list = document.getElementById("market-list");
    if (!j.listings?.length) {
      list.innerHTML = `<div class="empty"><div class="big">🕊️</div>
        Nothing listed for resale yet. The marketplace opens as owners list titles.</div>`;
      return;
    }
    const grid = document.createElement("div"); grid.className = "grid";
    grid.innerHTML = j.listings.map((t) => titleCard(t)).join("");
    list.innerHTML = ""; list.appendChild(grid);
  } catch {
    document.getElementById("market-list").innerHTML =
      `<div class="empty"><div class="big">📡</div>Listings are unavailable right now.</div>`;
  }
}

// ---------- store ----------
const MEDIA_SECTIONS = [
  { key: "book",  label: "Books", empty: "The bookshelf awaits its first title." },
  { key: "music", label: "Music", empty: "No music on the shelf yet." },
];
const mediaLabel = (t) => (t.mediaType === "music" ? "music" : "book"); // default book

async function renderCatalog() {
  const el = document.getElementById("catalog");
  el.innerHTML = `
    <div class="hero">
      <div class="crest"><span class="dot"></span> permanent · non-revocable · yours</div>
      <h1>The shelves</h1>
      <p class="sub">Every purchase here is a permanent copy. Not a license we can revoke,
      not a stream we can switch off — a file that lives on your device, decryptable forever,
      verified locally. One payment. Yours for keeps.</p>
    </div>`;
  let cat;
  try { cat = await (await fetch("/api/catalog")).json(); }
  catch { el.innerHTML += `<div class="empty"><div class="big">📡</div>Couldn't reach the store. Try refreshing.</div>`; return; }
  if (!cat.titles.length) {
    el.innerHTML += `<div class="empty">The shelves await their first title.</div>`;
    return;
  }
  // "From creators you follow" — client-side follow list (no account needed)
  const follows = getFollows();
  const followed = cat.titles.filter((t) => follows[t.creatorAddress]);
  if (followed.length) {
    el.insertAdjacentHTML("beforeend", `
      <div class="label">From creators you follow</div>`);
    const fg = document.createElement("div"); fg.className = "grid";
    fg.innerHTML = followed.map((t) => titleCard(t)).join("");
    el.appendChild(fg);
  }

  // Collections (series/bundles) — creator-made, honest discounts.
  try {
    const cr = await fetch("/api/collections");
    const { collections } = await cr.json();
    if (collections.length) {
      el.insertAdjacentHTML("beforeend",
        `<div class="label" style="margin-top:1.6rem">Collections</div>`);
      for (const col of collections) {
        const total = col.titles.reduce((s, t) => s + Number(t.priceUsd ?? 0), 0);
        const price = Math.round(total * (100 - (col.bundlePct ?? 0))) / 100;
        el.insertAdjacentHTML("beforeend", `
          <div class="librow" style="margin-top:.6rem">
            <div class="thumb serif">${initial(col.name)}</div>
            <div class="meta"><b>${escapeHtml(col.name)}</b>
              <span>${col.titles.length} titles · $${total.toFixed(2)} separately ·
              <b>$${price.toFixed(2)} as a bundle</b> (save ${col.bundlePct}%)</span></div>
            <div class="rowbtns">
              <button class="ghost" onclick="window.buyCollection('${col.id}')">Buy bundle</button>
            </div>
          </div>`);
      }
    }
  } catch { /* collections unreachable -> skip section */ }

  for (const sec of MEDIA_SECTIONS) {
    const titles = cat.titles.filter((t) => mediaLabel(t) === sec.key);
    el.insertAdjacentHTML("beforeend", `
      <div class="label">${sec.label}
        <span class="count">${titles.length ? titles.length + (titles.length === 1 ? " title" : " titles") : ""}</span></div>`);
    if (!titles.length) {
      el.insertAdjacentHTML("beforeend", `<p class="sub" style="margin:-.4rem 0 1.2rem">${sec.empty}</p>`);
      continue;
    }
    const grid = document.createElement("div"); grid.className = "grid";
    grid.innerHTML = titles.map((t) => titleCard(t)).join("");
    el.appendChild(grid);
  }
}

function titleCard(t) {
  return `
    <div class="book">
      <div class="cover" style="${coverStyle(t.title)}">
        <div class="initial">${initial(t.title)}</div>
        <div class="badge">${t.priceUsd > 0 ? "$" + t.priceUsd.toFixed(2) : "FREE"}</div>
      </div>
      <div class="body">
        <h2>${escapeHtml(t.title)}</h2>
        <p class="blurb">${escapeHtml(t.blurb ?? "")}</p>
        <div class="pricerow">
          <div class="price">$${t.priceUsd.toFixed(2)}<small>one payment · yours forever</small></div>
          <button class="followbtn${isFollowing(t.creatorAddress) ? " on" : ""}" title="Follow this creator"
            onclick="window.toggleFollow('${t.creatorAddress ?? ""}','${escapeHtml(t.title).replace(/'/g,"&#39;")}')">${isFollowing(t.creatorAddress) ? "Following" : "Follow"}</button>
          <button class="buy" onclick="window.buy('${t.id}')">Buy</button>
        </div>
      </div>
    </div>`;
}

export function saveReceipt(r) {
  const lib = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
  lib.push(r);
  localStorage.setItem("frehold.library", JSON.stringify(lib));
}
export function downloadReceipt(r) {
  const blob = new Blob([JSON.stringify(r, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "frehold-receipt-" + (r.titleId ?? r.title).replace(/\W+/g, "-") + ".json";
  a.click();
}
export async function renderLibrary() {
  const el = document.getElementById("library");
  const lib = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
  if (!lib.length) {
    el.innerHTML = `<h1>My Library</h1><p class="sub">Nothing here yet — buy something, and it never leaves.</p>`;
    return;
  }
  el.innerHTML = `<h1>My Library</h1>
    <p class="sub" style="margin-bottom:1.5rem">${lib.length} title${lib.length>1?"s":""}, owned permanently. Receipts are saved on your device — keep them.</p>` +
    lib.map((r, i) => `
    <div class="librow">
      <div class="thumb" style="${coverStyle(r.title)}">${initial(r.title)}</div>
      <div class="meta"><b>${escapeHtml(r.title)}</b><span>purchased · yours forever</span></div>
      <div class="rowbtns">
        <button class="ghost" onclick="window.downloadReceipt(${i})">Receipt</button>
        <button class="buy" onclick="window.read(${i})">Read</button>
      </div>
    </div>`).join("");
}

// ---------- account ----------
export async function renderAccount() {
  const el = document.getElementById("account");
  const invisibleEmail = state.invisible ? state.invisible.email : null;
  el.innerHTML = `
    <h1>Account</h1>
    <p class="sub" style="margin-bottom:1.5rem">Your account is yours alone — there is no Frehold
    database of users. Your credentials live only on your devices; purchases live where no company can take them away.</p>
    <div class="card"><h2>Signed in as</h2><div class="kv" id="acct-wallet">not signed in</div>
      ${invisibleEmail ? `<p class="hint">email account · ${escapeHtml(invisibleEmail)}</p>` : ""}
    </div>
    <div class="card"><h2>Frehold identity</h2><div class="kv" id="acct-profile">checking chain…</div></div>
    <div class="card"><h2>Using an existing crypto wallet?</h2>
      <p>Any standard wallet works here — extensions, mobile apps, or hardware like the Tangem ring.
      You're never locked into one provider.</p></div>
    <div class="card"><h2>Security</h2>
      <p>${SESSION_PROOF && sessionProofValid(state.walletAddr)
        ? "Library unlocked for this session — reading is smooth until you close your browser."
        : "Extra security is on: your first read this session asks for one quick confirmation."}</p></div>
    <div class="card"><h2>Keys &amp; backup (this device)</h2>
      <p>Your access credentials are generated locally, never sent anywhere except anonymously
      at purchase. Back them up — <b>a backup file restores your whole library on any device.</b>
      Anyone with this file can read your library, so store it somewhere safe.</p>
      <div style="margin-top:.8rem;display:flex;gap:.7rem;flex-wrap:wrap">
        <button class="ghost" onclick="window.exportKeys()">Export backup</button>
        <label class="ghost" style="display:inline-flex;align-items:center;cursor:pointer">
          Import backup<input type="file" id="import-keys" accept=".json"
            style="position:absolute;width:1px;height:1px;opacity:0">
        </label>
      </div>
      <div id="import-status" class="hint" style="margin-top:.6rem"></div>
    </div>
    <div class="card"><h2>Creators you follow</h2>
      <p id="acct-follows">—</p>
      <p class="hint" style="font-size:.75rem;margin-top:.4rem">Follows live only on this device.</p></div>
    <div class="card"><h2>Library lock (theft protection)</h2>
      <div style="margin-top:.8rem">
        ${keypairLocked()
          ? `<button class="ghost" onclick="window.unlockLibrary()">Unlock library</button>
             <p style="margin-top:.4rem">Keys are passphrase-sealed. Reading requires unlocking.</p>`
          : `<button class="ghost" onclick="window.lockLibrary()">Lock library (theft protection)</button>
             <p style="margin-top:.4rem">Seals your decryption keys behind a passphrase on this device.</p>`}
      </div></div>`;
  const fl = Object.entries(getFollows());
  document.getElementById("acct-follows").innerHTML = fl.length
    ? fl.map(([addr, f]) => `${escapeHtml(f.name ?? addr.slice(0, 10) + "…")} <button class="ghost" style="padding:.25rem .5rem;font-size:.75rem" onclick="window.toggleFollow('${addr}')">Unfollow</button>`).join("<br>")
    : "Nothing yet — press Follow on any title.";
  document.getElementById("import-keys").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const st = document.getElementById("import-status");
    try { st.textContent = "Importing…"; await importKeys(f); st.textContent = ""; show("account"); }
    catch (err) { st.textContent = err.message === "cancelled" ? "" : "Import failed: " + err.message; }
  });
  try {
    const addr = await connectWallet();
    document.getElementById("acct-wallet").textContent = addr;
    const prof = await (await fetch("/profile/" + addr)).json();
    document.getElementById("acct-profile").textContent =
      prof.exists ? ("profile " + prof.profileId) : "no Frehold profile for this wallet yet";
  } catch (e) {
    document.getElementById("acct-wallet").textContent = "—";
    document.getElementById("acct-profile").textContent = e.message;
  }
}

export async function renderDashboard() {
  const el = document.getElementById("dashboard");
  if (!state.walletAddr) {
    el.innerHTML = `<h1>Creator Dashboard</h1>
      <p class="sub">Connect a wallet to publish. (Phase 1: publishing is open to
      creator allowlist members — you're on it if the operator added your address.)</p>`;
    return;
  }
  el.innerHTML = `<h1>Creator Dashboard</h1>
    <p class="sub" style="margin-bottom:1.5rem">Publishing as <b>${state.walletAddr.slice(0,10)}…${state.walletAddr.slice(-4)}</b>.
    Frehold handles protection and permanent storage — you just upload and price.</p>
    <div class="dash-form">
      <div class="dash-title-row"><h2 style="font-size:1.05rem;margin:0">Publish a title</h2>
        <span style="font-size:.75rem;color:var(--soft)">encrypted · permanent · non-revocable</span></div>
      <label>Kind</label>
      <select id="pub-media" style="padding:.55rem;border-radius:.5rem;background:var(--card);color:inherit;border:1px solid var(--line)">
        <option value="book" selected>Book</option>
        <option value="music">Music</option>
      </select>
      <label for="pub-title">Title</label>
      <input type="text" id="pub-title" maxlength="80" placeholder="The Ember Archive">
      <label for="pub-blurb">Blurb (shown on the store)</label>
      <textarea id="pub-blurb" maxlength="280" placeholder="One sentence about the work."></textarea>
      <label for="pub-price">Price (USD)</label>
      <input type="number" id="pub-price" min="0" step="0.01" value="0.00">
      <div class="pricehint">List price includes processing — you keep the list price minus the platform fee. One payment, buyer owns forever.</div>
      <label for="pub-payout" style="margin-top:.8rem">Payout address (optional)</label>
      <input type="text" id="pub-payout" placeholder="0x… — leave blank to use your wallet">
      <div class="pricehint">Where sales revenue lands, instantly, on every purchase. Leave blank to get paid to your connected wallet.</div>
      <label>Your manuscript</label>
      <div class="filebox" id="pub-filebox" onclick="document.getElementById('pub-file').click()">
        Drop a file here or click to choose<br><small>books: .pdf .txt .epub — music: .mp3 .flac .wav — encrypted on upload</small>
      </div>
      <input type="file" id="pub-file" style="display:none"
        accept=".pdf,.txt,.epub,.zip,.md,.html,.mp3,.flac,.wav,.ogg,.m4a">
      <div style="margin-top:1.2rem;display:flex;gap:.7rem;align-items:center">
        <button class="buy" id="pub-submit" onclick="window.publishTitle()">Publish</button>
        <span id="pub-status" style="font-size:.82rem;color:var(--soft)"></span>
      </div>
    </div>
    <h2 style="margin-top:2rem;font-size:1.1rem">Your public identity</h2>
    <p class="sub" style="margin-bottom:.6rem">Shown on your creator page. Pen names welcome.</p>
    <input type="text" id="prof-name" placeholder="Display name" maxlength="60" style="width:70%">
    <input type="text" id="prof-tagline" placeholder="One-line tagline (optional)" maxlength="200" style="width:70%;margin-top:.4rem">
    <button class="ghost" style="font-size:.78rem;padding:.3rem .7rem;margin-top:.5rem"
      onclick="window.saveProfileUI()">Save identity</button>

    <h2 style="margin-top:2rem;font-size:1.1rem">Collections</h2>
    <p class="sub" style="margin-bottom:.6rem">Group titles into a series or bundle. Buyers get the bundle at a discount; every title still earns its share.</p>
    <input type="text" id="col-name" placeholder="Collection name (e.g. The Abyss Saga)" maxlength="80" style="width:70%">
    <input type="text" id="col-blurb" placeholder="What ties these works together? (optional)" maxlength="200" style="width:70%;margin-top:.4rem">
    <div id="col-titles" style="margin-top:.6rem"></div>
    <div style="display:flex;gap:.5rem;margin-top:.5rem;align-items:center">
      <label style="font-size:.78rem">Bundle discount %:</label>
      <input type="number" id="col-pct" min="0" max="90" step="5" value="20" style="width:70px">
      <button class="ghost" style="font-size:.78rem;padding:.3rem .7rem"
        onclick="window.saveCollectionUI()">Save collection</button>
    </div>
    <div id="col-list" style="margin-top:.8rem"></div>

    <h2 style="margin-top:2rem;font-size:1.1rem">Royalties</h2>
    <p class="sub" style="margin-bottom:.6rem">Sales revenue lands in your wallet the moment each purchase confirms — no payout queues, no thresholds.</p>
    <button class="ghost" style="font-size:.78rem;padding:.3rem .7rem" onclick="window.loadEarnings()">View royalties</button>
    <div id="earnings-box"></div>
    <h2 style="margin-top:2rem;font-size:1.1rem">Your titles</h2>
    <div id="dash-titles"><p class="sub">Loading…</p></div>`;
  document.getElementById("pub-file").addEventListener("change", (e) => {
    window.PENDING_FILE = e.target.files[0] ?? null;
    const box = document.getElementById("pub-filebox");
    box.classList.toggle("has", !!window.PENDING_FILE);
    box.innerHTML = window.PENDING_FILE
      ? `<b>${escapeHtml(window.PENDING_FILE.name)}</b><br><small>${(window.PENDING_FILE.size/1024).toFixed(1)} KB — click to change</small>`
      : `Drop a file here or click to choose`;
  });
  try {
    const r = await fetch("/api/creator/titles/" + state.walletAddr);
    const j = await r.json();
    const box = document.getElementById("dash-titles");
    if (!j.titles?.length) { box.innerHTML = `<p class="sub">Nothing published yet.</p>`; return; }
    box.innerHTML = j.titles.map((t) => `
      <div class="librow">
        <div class="thumb" style="${coverStyle(t.title)}">${initial(t.title)}</div>
        <div class="meta"><b>${escapeHtml(t.title)}</b><span>$${t.priceUsd.toFixed(2)} · live on the store</span></div>
        <button class="ghost" style="font-size:.72rem;padding:.25rem .5rem"
          onclick="window.creatorPage('${(t.creatorAddress ?? "").toLowerCase()}')">View public page</button>
        <div class="rowbtns">
          <button class="ghost" onclick="window.show('store')">View</button>
          <button class="ghost" onclick="window.repriceUI('${t.id}',${t.priceUsd})">Reprice</button>
        </div>
      </div>`).join("");
  } catch (e) {
    document.getElementById("dash-titles").innerHTML = `<p class="sub">Couldn't load titles: ${escapeHtml(e.message)}</p>`;
  }
}

// ---- Public creator page (#/creator/<address>) ----
export async function renderCreatorPage(addr) {
  const el = document.getElementById("view-creator");
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  el.classList.add("active");
  let data = { titles: [] };
  try {
    const r = await fetch("/api/creator/titles/" + addr);
    if (!r.ok) throw new Error("creator not found");
    data = await r.json();
  } catch {
    el.innerHTML = `<h2 class="serif">Creator not found</h2>
      <p>This creator isn't on Frehold (yet).</p>
      <button class="ghost" onclick="window.show('store')">Back to the store</button>`;
    return;
  }
  const name = data.name || addr.slice(0, 10) + "…" + addr.slice(-6);
  const tagline = data.tagline
    ? `<p class="hint">${eh(data.tagline)}</p>`
    : "";
  const following = isFollowing(addr);
  el.innerHTML = `
    <div class="creator-head">
      <div class="cover serif" style="width:72px;height:72px;font-size:2.2rem">${eh(initial(name))}</div>
      <div>
        <h2 class="serif">${eh(name)}</h2>
        ${tagline}
        <p class="hint">Ownership registry: every purchase below is public,
        permanent, and viewable by anyone.</p>
      </div>
      <button class="followbtn${following ? " on" : ""}" id="creator-follow"
        onclick="window.toggleFollow('${addr}','${eh(name).replace(/'/g, "&#39;")}')">
        ${following ? "Following" : "Follow"}</button>
    </div>
    <div class="label" style="margin-top:1.4rem">Works</div>
    ${data.titles.length ? `<div class="grid">${data.titles.map((t) =>
      titleCard(t)).join("")}</div>`
      : `<p>No published works yet.</p>`}
    <button class="ghost" style="margin-top:1.2rem" onclick="window.show('store')">Back to the store</button>`;
}

// ---- Dashboard self-service UI handlers ----
window.saveProfileUI = async () => {
  try {
    await saveProfile(document.getElementById("prof-name").value.trim(),
      document.getElementById("prof-tagline").value.trim() || undefined);
  } catch (e) { alert(e.message); }
};

window.repriceUI = async (titleId, current) => {
  const inp = prompt("New price (USD). Creators reprice freely, forever — prices only change because you changed them.", String(current));
  if (inp === null) return;
  const price = Number(inp);
  if (!(price >= 0 && price <= 1000)) { alert("Price must be 0-1000."); return; }
  try { await repriceTitle(titleId, price); } catch (e) { alert(e.message); }
};

window.saveCollectionUI = async () => {
  const name = document.getElementById("col-name").value.trim();
  if (!name) { alert("Give the collection a name."); return; }
  const boxes = [...document.querySelectorAll("#col-titles input:checked")];
  const titleIds = boxes.map((b) => b.value);
  if (!titleIds.length) { alert("Pick at least one title."); return; }
  const pct = Number(document.getElementById("col-pct").value || 0);
  try {
    await saveCollection(name,
      document.getElementById("col-blurb").value.trim() || undefined,
      titleIds, pct);
    await renderCollectionsList();
  } catch (e) { alert(e.message); }
};

async function renderCollectionsList() {
  const box = document.getElementById("col-list");
  if (!box) return;
  try {
    const r = await fetch("/api/collections");
    const { collections } = await r.json();
    const mine = collections.filter((c) =>
      (c.creatorAddress ?? "").toLowerCase() === myAddress()?.toLowerCase?.());
    box.innerHTML = mine.length ? mine.map((c) =>
      `<div class="meta"><b>${escapeHtml(c.name)}</b>
        <span>${c.titles.length} titles · ${c.bundlePct}% bundle discount · live on the store</span></div>`
    ).join("") : `<p class="sub">No collections yet.</p>`;
  } catch { box.innerHTML = ""; }
}

// Populate the title-checkbox picker after the dashboard loads titles.
const _origRenderDashboard = renderDashboard;
export async function renderDashboardWithExtras() {
  await _origRenderDashboard();
  const wrap = document.getElementById("col-titles");
  if (!wrap) return;
  try {
    const r = await fetch("/api/creator/titles/" + myAddress());
    const j = await r.json();
    wrap.innerHTML = (j.titles || []).map((t) =>
      `<label style="display:block;font-size:.82rem;margin:.15rem 0">
        <input type="checkbox" value="${t.id}"> ${escapeHtml(t.title)}</label>`).join("")
      || `<p class="sub">Publish a title first.</p>`;
    await renderCollectionsList();
  } catch {}
}
// Replace the exported renderDashboard with the extended version.
renderDashboard = renderDashboardWithExtras;
