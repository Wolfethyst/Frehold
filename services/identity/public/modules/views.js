// View switching + the five views: store, library, account, dashboard.
// Each sub-view lives in its own module; this file only routes.
import { escapeHtml, coverStyle, initial } from "./helpers.js";
import { getFollows, isFollowing } from "./helpers.js";
import { keypairLocked } from "./lock.js";
import { exportKeys, importKeys } from "./keys.js";
import { state, SESSION_PROOF, sessionProofValid } from "./state.js";
import { connectWallet } from "./wallet.js";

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
  { key: "book",  label: "Books",  icon: "📖", empty: "The bookshelf awaits its first title." },
  { key: "music", label: "Music",  icon: "🎵", empty: "No tracks on the shelf yet." },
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
    el.innerHTML += `<div class="empty"><div class="big">🕯️</div>The shelves await their first title.</div>`;
    return;
  }
  // "From creators you follow" — client-side follow list (no account needed)
  const follows = getFollows();
  const followed = cat.titles.filter((t) => follows[t.creatorAddress]);
  if (followed.length) {
    el.insertAdjacentHTML("beforeend", `
      <h2 class="section-head" style="margin:2rem 0 .8rem">★ From creators you follow</h2>`);
    const fg = document.createElement("div"); fg.className = "grid";
    fg.innerHTML = followed.map((t) => titleCard(t)).join("");
    el.appendChild(fg);
  }

  for (const sec of MEDIA_SECTIONS) {
    const titles = cat.titles.filter((t) => mediaLabel(t) === sec.key);
    el.insertAdjacentHTML("beforeend", `
      <h2 class="section-head" style="margin:2rem 0 .8rem">${sec.icon} ${sec.label}
        <span style="font-weight:400;color:var(--soft);font-size:.85rem">${titles.length ? titles.length + (titles.length === 1 ? " title" : " titles") : ""}</span></h2>`);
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
          <button class="ghost" style="padding:.45rem .6rem" title="Follow this creator"
            onclick="window.toggleFollow('${t.creatorAddress ?? ""}','${escapeHtml(t.title).replace(/'/g,"&#39;")}')">${isFollowing(t.creatorAddress) ? "★" : "☆"}</button>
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
      <p id="acct-follows">—</p></div>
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
    ? fl.map(([addr, f]) => `${escapeHtml(f.name ?? addr.slice(0, 10) + "…")} <button class="ghost" style="padding:.25rem .5rem;font-size:.75rem" onclick="window.toggleFollow('${addr}')">unfollow</button>`).join("<br>")
    : "You're not following anyone yet — tap ☆ on any title.";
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
        <option value="book" selected>📖 Book</option>
        <option value="music">🎵 Music</option>
      </select>
      <label for="pub-title">Title</label>
      <input type="text" id="pub-title" maxlength="80" placeholder="The Ember Archive">
      <label for="pub-blurb">Blurb (shown on the store)</label>
      <textarea id="pub-blurb" maxlength="280" placeholder="One sentence about the work."></textarea>
      <label for="pub-price">Price (USD)</label>
      <input type="number" id="pub-price" min="0" step="0.01" value="0.00">
      <div class="pricehint">List price includes processing — you keep the list price minus the platform fee. One payment, buyer owns forever.</div>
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
        <div class="rowbtns"><button class="ghost" onclick="window.show('store')">View</button></div>
      </div>`).join("");
  } catch (e) {
    document.getElementById("dash-titles").innerHTML = `<p class="sub">Couldn't load titles: ${escapeHtml(e.message)}</p>`;
  }
}

