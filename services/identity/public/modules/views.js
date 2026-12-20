// View switching + the five views: store, library, account, dashboard.
// Each sub-view lives in its own module; this file only routes.
import { readerParagraphs } from "./player.js?v={{BUILD_STAMP}}";

// Many call sites use the full name; keep both available.
const escapeHtml = eh;
import { themedForm, avatarGradient, THEMES, setTheme, getTheme, getCart, inCart, addToCart, removeFromCart, clearCart, renderCartBadge } from "./helpers.js?v={{BUILD_STAMP}}";
import { keypairLocked } from "./lock.js?v={{BUILD_STAMP}}";
import { exportKeys, importKeys } from "./keys.js?v={{BUILD_STAMP}}";
import { msg, api, themedPrompt, escapeHtml as eh, getFollows, isFollowing, initial, coverStyle, toggleFollow, themedConfirm, displayName } from "./helpers.js?v={{BUILD_STAMP}}";
import { state, SESSION_PROOF, sessionProofValid } from "./state.js?v={{BUILD_STAMP}}";
import { connectWallet } from "./wallet.js?v={{BUILD_STAMP}}";
import { startStudioTour } from "./tutorial.js?v={{BUILD_STAMP}}";
import { saveProfile, repriceTitle, renameTitle, saveCollection, myAddress } from "./followsync.js?v={{BUILD_STAMP}}";


export async function renderCart() {
  const el = document.getElementById("view-cart");
  if (!el) return;
  const ids = getCart();
  renderCartBadge();
  if (!ids.length) { el.innerHTML = '<div class="hero"><h1>Your cart is empty</h1><p>Browse the store and add works you want.</p><button class="primary" onclick="show(\'store\')">Browse the store</button></div>'; return; }
  try {
    const r = await fetch(api("/api/catalog"));
    const j = await r.json();
    const items = (j.titles ?? []).filter((t) => ids.includes(t.id));
    let total = 0;
    const rows = items.map((t) => { total += Number(t.priceUsd ?? 0);
      return `<div class="card" style="display:flex;gap:1rem;align-items:center;justify-content:space-between">
        <div><b>${escapeHtml(t.title)}</b><div style="opacity:.7;font-size:.85rem">by ${escapeHtml(t.creatorName ?? "Unnamed creator")}</div></div>
        <div style="display:flex;gap:.6rem;align-items:center">
          <span>$${Number(t.priceUsd ?? 0).toFixed(2)}</span>
          <button class="ghost" onclick="window.rmCart('${t.id}')">Remove</button>
        </div></div>`; }).join("");
    el.innerHTML = `<div class="hero"><h1>Cart</h1><p>${items.length} work${items.length===1?"":"s"} · $${total.toFixed(2)} total</p></div>
      ${rows}
      <div style="margin-top:1rem;display:flex;gap:.8rem">
        <button class="primary" onclick="window.checkoutCart()">Check out (${items.length}) — $${total.toFixed(2)}</button>
        <button class="ghost" onclick="window.clearCartUI()">Clear cart</button>
      </div>`;
  } catch (e) { el.innerHTML = "<p>Could not load cart: " + escapeHtml(e.message ?? String(e)) + "</p>"; }
}
window.renderCart = renderCart; window.rmCart = (id) => { removeFromCart(id); renderCart(); renderCatalog(); };
window.clearCartUI = () => { clearCart(); renderCart(); };
window.addCart = (id) => { addToCart(id); msg("Added to cart"); renderCatalog(); };
window.rmCartAnywhere = (id) => { removeFromCart(id); msg("Removed from cart"); renderCatalog(); renderCart?.(); };
window.restoreLibraryFromArweave = async () => {
  const st = document.getElementById("restore-status");
  try {
    st.textContent = "";
    const { state } = await import("./state.js?v={{BUILD_STAMP}}");
    if (!state.walletAddr) { st.textContent = "Connect your wallet first."; return; }
    st.textContent = "Scanning Arweave backups…";
    const r = await fetch(api("/api/library/restore?buyer=" + state.walletAddr));
    const j = await r.json();
    if (!r.ok) { st.textContent = "Restore failed: " + (j.error ?? r.status); return; }
    const incoming = j.receipts ?? [];
    const lib = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
    const have = new Set(lib.map((x) => x.titleId + "|" + (x.wrappedContentKey?.wrapped ?? "")));
    let added = 0;
    for (const rec of incoming) {
      const k = rec.titleId + "|" + (rec.wrappedContentKey?.wrapped ?? "");
      if (have.has(k)) continue;
      lib.push(rec); have.add(k); added++;
    }
    localStorage.setItem("frehold.library", JSON.stringify(lib));
    st.textContent = added
      ? "Restored " + added + " purchase" + (added > 1 ? "s" : "") + " from Arweave."
      : "You already have everything this scan found.";
    if (added) { show("library"); }
  } catch (e) { st.textContent = "Restore failed: " + (e.message ?? e); }
};

window.confirmBuy = async (id, title, price) => {
  const ok = await themedConfirm("Buy \"" + title + "\"?", {
    body: "$" + price.toFixed(2) + " goes straight to the creator (held as USDC, a digital dollar — 1 USDC = $1). One payment · yours to keep forever. All sales final.",
    okText: "Buy now", cancelText: "Cancel" });
  if (ok) window.buy(id);
};

export function show(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById("view-" + name).classList.add("active");
  document.querySelectorAll("nav button").forEach((b) => b.classList.remove("on"));
  const nb = document.getElementById("nav-" + name); if (nb) nb.classList.add("on");
  if (name === "store") renderCatalog();
  if (name === "following") renderFollowing();
  if (name === "cart") renderCart();
  if (name === "library") renderLibrary();
  if (name === "account") { show._dashTab = "account"; show("dashboard"); return; }
  if (name === "dashboard") { renderDashboard(); if (show._dashTab) { const t = show._dashTab; show._dashTab = null; setTimeout(() => openDashTab(t), 0); } }
  if (name === "market") renderMarket();
}



// ---------- Following tab: follows as a first-class browsing surface ----------
// Sits beside Store/Library/Dashboard in the nav. Creator chips up top, all
// their titles below, newest publish first. Edits don't refresh publishedAt,
// so ordering reflects real publish recency. Account keeps a pointer only.
export async function renderFollowing() {
  const el = document.getElementById("following-pane");
  if (!el) return;
  const follows = getFollows();
  const followAddrs = Object.keys(follows);
  el.innerHTML = `
    <div class="hero">
      <div class="crest"><span class="dot"></span> the people you chose</div>
      <h1>Following</h1>
      <p class="sub">New work from the creators you follow, all in one place.</p>
    </div>`;
  if (!followAddrs.length) {
    el.innerHTML += `
      <div class="empty">You aren't following anyone yet.
        Find a work you love on the <button class="ghost" style="font:inherit" onclick="window.show('store')">store</button> and follow its creator.</div>`;
    return;
  }
  let cat;
  try { cat = await (await fetch(api("/api/catalog"))).json(); }
  catch { el.innerHTML += `<div class="empty">Couldn't reach the store. Try refreshing.</div>`; return; }
  const chips = followAddrs.map((a) =>
    '<span class="chip"><a href="#/creator/' + a + '" data-namefor="' + a + '">' +
    escapeHtml(follows[a]?.name ?? "…") + "</a></span>").join("");
  el.innerHTML += `<div class="label">Creators</div><div class="followchips">` + chips + `</div>`;

  // Async name fill for followed creators whose names aren't in the local
  // follow cache — never display an address.
  (async () => {
    for (const a of followAddrs) {
      if (follows[a]?.name) continue;
      const nm = await displayName(a);
      const link = el.querySelector('[data-namefor="' + a + '"]');
      if (link) link.textContent = nm ?? "Unnamed creator";
    }
  })();
  const theirs = cat.titles
    .filter((t) => follows[(t.creatorAddress ?? "").toLowerCase()])
    .sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
  el.innerHTML += `<div class="label" style="margin-top:1.4rem">Their works
    <span class="count">` + (theirs.length || "") + `</span></div>`;
  if (!theirs.length) {
    el.innerHTML += `<p class="sub">None of the creators you follow have published yet.</p>`;
    return;
  }
  const fg = document.createElement("div"); fg.className = "grid";
  fg.innerHTML = theirs.map((t) => titleCard(t)).join("");
  el.appendChild(fg);
}

// ---------- resale marketplace (ships hidden until FREHOLD_MARKETPLACE=1) ----------
export async function renderMarket() {
  const el = document.getElementById("market");
  el.innerHTML = `<div class="studio-head"><h1>Marketplace</h1></div>
    <p class="sub" style="margin-bottom:1.5rem">Owners sell to other owners directly. Every sale is verified on the public registry, and creators keep their share.</p>
    <div id="market-list"><p class="sub">Loading…</p></div>`;
  try {
    const r = await fetch(api("/api/market/listings"));
    if (!r.ok) throw new Error("listings unavailable");
    const j = await r.json();
    const list = document.getElementById("market-list");
    if (!j.listings?.length) {
      list.innerHTML = `<div class="empty">Nothing listed for resale yet.</div>`;
      return;
    }
    const grid = document.createElement("div"); grid.className = "grid";
    grid.innerHTML = j.listings.map((t) => titleCard(t)).join("");
    list.innerHTML = ""; list.appendChild(grid);
  } catch {
    document.getElementById("market-list").innerHTML =
      `<div class="empty">Listings are unavailable right now.</div>`;
  }
}

// ---------- store ----------
const MEDIA_SECTIONS = [
  { key: "book",  label: "Books & Writing", empty: "Nothing published here yet." },
  { key: "music", label: "Music", empty: "No music published here yet." },
  { key: "video", label: "Film & Video", empty: "No film or video published here yet." },
  { key: "art",  label: "Art", empty: "No art published here yet." },
];
const mediaLabel = (t) => (MEDIA_SECTIONS.some((m) => m.key === t.mediaType) ? t.mediaType : "book");

async function renderCatalog() {
  const el = document.getElementById("catalog");
  el.innerHTML = `
    <div class="hero">
      <div class="crest"><span class="dot"></span> permanent · non-revocable · yours</div>
      <h1 style="font-family:Fraunces,Georgia,serif">Browse</h1>
      <p class="sub">When you buy something here, you keep it. The file is yours to download and
      read forever, and no one can take that back.</p>
      <input id="creator-search" type="search" placeholder="Search creators…" autocomplete="off"
        style="width:min(28rem,100%);font:inherit;padding:.55rem .8rem;border:1px solid var(--border);border-radius:10px;background:var(--paper);color:var(--ink);outline:none;margin-top:.8rem"
        oninput="window.creatorSearch(this.value)" />
      <div id="creator-search-results" style="margin-top:.5rem"></div>
    </div>`;
  // Skeleton while the catalog loads (kills the blank-store flash).
  el.innerHTML += `<div id="cat-skeleton" class="grid" aria-busy="true">
    ${[0,1,2,3,4,5].map(() => `<div class="card card-look skel"></div>`).join("")}
  </div>`;
  let cat;
  try { cat = await (await fetch(api("/api/catalog"))).json(); }
  catch {
    el.innerHTML = `<div class="hero">…</div><div class="empty">Couldn't reach the store. Try refreshing.</div>`;
    return;
  }
  document.getElementById("cat-skeleton")?.remove();
  if (!cat.titles.length) {
    el.innerHTML += `<div class="empty">Nothing published yet. The first creator could be you.</div>`;
    return;
  }
  // "New from creators you follow" — NEW PUBLISHES ONLY (publishedAt within
  // 30 days). Edits never touch publishedAt, so a repriced or renamed title
  // can't reappear here. Hidden entirely when nothing qualifies.
  const NEW_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
  const followsNow = getFollows();
  const newFromFollowed = cat.titles
    .filter((t) => followsNow[(t.creatorAddress ?? "").toLowerCase()])
    .filter((t) => (t.publishedAt ?? 0) > Date.now() - NEW_WINDOW_MS);
  if (newFromFollowed.length) {
    const label = document.createElement("div");
    label.className = "label";
    label.style.marginTop = "1.2rem";
    label.innerHTML = 'New from creators you follow <span class="count">' + newFromFollowed.length + "</span>";
    el.appendChild(label);
    const ng = document.createElement("div"); ng.className = "grid";
    ng.innerHTML = newFromFollowed.map((t) => titleCard(t)).join("");
    el.appendChild(ng);
  }
  // Debounced search: works AND creators, from the unified endpoint.
  let _searchTimer = null;
  window.creatorSearch = (q) => {
    clearTimeout(_searchTimer);
    const box = document.getElementById("creator-search-results");
    if (!box) return;
    if (!q.trim()) { box.innerHTML = ""; return; }
    _searchTimer = setTimeout(async () => {
      try {
        const r = await fetch(api("/api/search?q=") + encodeURIComponent(q.trim()));
        const { works, creators } = await r.json();
        const parts = [];
        if (creators?.length) {
          parts.push('<div class="label" style="margin-top:.2rem">Creators</div>');
          for (const x of creators) {
            const shown = escapeHtml(x.name ?? "Unnamed creator");
            const tag = x.tagline ? " · " + escapeHtml(x.tagline.slice(0, 60)) : "";
            const n = x.titleCount === 1 ? "title" : "titles";
            parts.push('<div class="librow" style="margin-top:.3rem;cursor:pointer" onclick="window.creatorPage(\'' + x.address + '\')">' +
              '<div class="thumb serif">' + initial(x.name ?? "") + "</div>" +
              '<div class="meta"><b>' + shown + "</b><span>" + x.titleCount + " " + n + tag + "</span></div></div>");
          }
        }
        if (works?.length) {
          parts.push('<div class="label" style="margin-top:.8rem">Works</div>');
          const wg = document.createElement("div");
          // Full titleCards: real covers, real buy/cart buttons — the search
          // results ARE the store cards, not a teaser list.
          parts.push('<div id="search-works-grid"></div>');
          box.innerHTML = parts.join("");
          const grid = document.getElementById("search-works-grid");
          grid.className = "grid";
          grid.innerHTML = works.map((t) => titleCard(t)).join("");
          return;
        }
        box.innerHTML = parts.length
          ? parts.join("")
          : '<p class="sub" style="margin:.2rem 0">Nothing on the store matches that search yet.</p>';
      } catch { box.innerHTML = ""; }
    }, 300);
  };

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
    const cr = await fetch(api("/api/collections"));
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
              <button class="primary" onclick="window.buyCollection('${col.id}')">Buy bundle</button>
            </div>
          </div>`);
      }
    }
  } catch { /* collections unreachable -> skip section */ }

  for (const sec of MEDIA_SECTIONS) {
    const titles = cat.titles.filter((t) => mediaLabel(t) === sec.key);
    // Advisor: empty categories made the store feel emptier than it is —
    // hide them entirely rather than showing "No music published here yet".
    if (!titles.length) continue;
    el.insertAdjacentHTML("beforeend", `
      <div class="label">${sec.label}
        <span class="count">${titles.length + (titles.length === 1 ? " title" : " titles")}</span></div>`);
    const grid = document.createElement("div"); grid.className = "grid";
    grid.innerHTML = titles.map((t) => titleCard(t)).join("");
    el.appendChild(grid);
  }
}

function titleCard(t) {
  return `
    <div class="book">
      <div class="cover" style="${t.coverUrl ? "padding:0" : coverStyle(t.title)}">${t.coverUrl ? `<img src="${api(t.coverUrl)}" alt="${eh(t.title)}" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">` : ""}
        ${t.coverUrl ? "" : `<div class="initial">${initial(t.title)}</div>`}
      </div>
      <div class="body">
        <h2>${escapeHtml(t.title)}</h2>
        ${t.creatorAddress ? `<a class="byline" href="#/creator/${t.creatorAddress}">by ${escapeHtml(t.creatorName ?? "Unnamed creator")}</a>` : ""}
        <p class="blurb">${escapeHtml(t.blurb ?? "")}</p>
        ${t.tracks?.length ? `<div class="tracklist">${t.tracks.map((tr, i) =>
          `<div class="trow"><span class="tnum">${i + 1}</span>
           <span class="tname">${escapeHtml(tr.name)}</span></div>`).join("")}
          <div class="trow"><span class="tnum"></span><span class="tname" style="color:var(--soft)">
            ${t.tracks.length} tracks</span></div></div>` : ""}
        <div class="pricerow">
          <div class="price">$${t.priceUsd.toFixed(2)}<small>one payment · yours to keep</small></div>
          <div style="display:flex;gap:.5rem">
            ${t.priceUsd > 0 && !inCart(t.id)
              ? `<button class="ghost" onclick="window.addCart('${t.id}')">Add to cart</button>`
              : t.priceUsd > 0 && inCart(t.id)
              ? `<button class="ghost" onclick="window.rmCartAnywhere('${t.id}')">In cart ✓ — remove</button>`
              : ""}
            <button class="primary" onclick="window.confirmBuy('${t.id}', '${t.title.replace(/'/g, "&#39;").replace(/"/g, "&quot;")}', ${t.priceUsd})">Buy</button>
          </div>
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
  const hidden = JSON.parse(localStorage.getItem("frehold.hiddenOldEditions") ?? "[]");
  const autoHide = localStorage.getItem("frehold.autoHideOldEditions") === "1";
  if (!lib.length) {
    el.innerHTML = `<div class="studio-head"><h1>Library</h1></div>
      <p class="sub">Nothing here yet. Buy something and it's yours for good.</p>`;
    return;
  }
  // Fetch current catalog editions so old-edition copies can show an update
  // notice (and be hidden / claimed). Fail soft: no catalog, no notices.
  let editions = {};
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    for (const t of (cat.titles ?? []))
      if (t.edition > 1) editions[t.id] = { n: t.edition, note: t.editionNote };
  } catch {}
  const visibleRows = [];
  lib.forEach((r, i) => {
    const newer = editions[r.titleId] && (r.edition ?? 1) < editions[r.titleId].n;
    const isHidden = hidden.includes(i) || (newer && autoHide);
    visibleRows.push({ r, i, newer, isHidden });
  });
  el.innerHTML = `<div class="studio-head"><h1>Library</h1>
      <span class="pill">${visibleRows.filter(x=>!x.isHidden).length} title${visibleRows.filter(x=>!x.isHidden).length>1?"s":""}</span></div>
    <p class="sub" style="margin-bottom:1.5rem">Everything here is yours for good. Your receipts are saved on this device, so hang onto them.</p>` +
    `<div style="display:flex;align-items:center;gap:.6rem;margin-bottom:1rem;font-size:.85rem">
      <label style="display:inline-flex;align-items:center;gap:.4rem;cursor:pointer">
        <input type="checkbox" id="lib-autohide" ${autoHide ? "checked" : ""}
          style="accent-color:var(--accent)"> Auto-hide old editions when an update is available</label>
    </div>` +
    visibleRows.map(({ r, i, newer, isHidden }) => `
    <div class="librow"${isHidden ? ` data-oldhidden="1" style="opacity:.55"` : ""}>
      <div class="thumb" style="${coverStyle(r.title)}">${initial(r.title)}</div>
      <div class="meta"><b>${escapeHtml(r.title)}</b>
        <span>${r.edition ? `edition ${r.edition} · ` : ""}purchased · yours forever</span>
        ${newer ? `<span style="color:var(--accent)">⟳ Update available — edition ${editions[r.titleId].n}${editions[r.titleId].note ? ": " + escapeHtml(editions[r.titleId].note) : ""}</span>` : ""}</div>
      <div class="rowbtns">
        ${newer ? `<button class="ghost" onclick="window.claimEdition(${i})" title="Get the new edition free — you own this work">Update</button>` : ""}
        ${newer && !isHidden ? `<button class="ghost" onclick="window.hideOldEdition(${i})" title="Tidy this row until you update">Hide</button>` : ""}
        <button class="ghost" onclick="window.downloadReceipt(${i})">Receipt</button>
        <button class="primary" onclick="window.read(${i})">${({music:"Listen", video:"Watch"}[r.mediaType] ?? "Read")}</button>
      </div>
    </div>`).join("");
  const ah = el.querySelector("#lib-autohide");
  if (ah) ah.onchange = () => {
    localStorage.setItem("frehold.autoHideOldEditions", ah.checked ? "1" : "0");
    renderLibrary();
  };
}

// ---------- account ----------
// Open a Dashboard tab by name by clicking its tab button — reuses the
// studio's own tab wiring (on-state, pane toggling, account render).
export function openDashTab(name) {
  const btn = document.querySelector('#studio-tabs .tab[data-tab="' + name + '"]');
  if (btn) btn.click();
}

export async function renderAccount() {
  const el = document.getElementById("pane-account");
  if (!el) return;
  const invisibleEmail = state.invisible ? state.invisible.email : null;
  el.innerHTML = `
    <p class="sub" style="margin-bottom:1.2rem">Your account follows you: sign in anywhere with the same email and PIN — or the same wallet — and your keys and library regenerate. Your purchases live where no company can reach them.</p>
    <div class="acct-grid">
      <div class="statcard"><div class="statcard-head">Signed in as</div>
        <div class="kv" id="acct-wallet">not signed in</div>
        ${invisibleEmail ? `<p class="hint">email account · ${escapeHtml(invisibleEmail)}</p>` : ""}
      </div>
      <div class="statcard"><div class="statcard-head">Frehold identity</div>
        <div class="kv" id="acct-profile">checking chain…</div></div>
      <div class="statcard"><div class="statcard-head">Security</div>
        <p>${SESSION_PROOF && sessionProofValid(state.walletAddr)
          ? "Identity session active — no signature needed for browsing, reading, follows or creator tools until it expires. Purchases and card top-ups always confirm separately."
          : "No active identity session — the next action that needs one will ask for a single wallet confirmation (valid 12 hours)."}</p></div>
      <div class="statcard"><div class="statcard-head">Using an existing wallet?</div>
        <p>Any standard wallet works here: browser extensions, mobile apps, hardware wallets. You're never locked into one.</p></div>
      <div class="statcard"><div class="statcard-head">Switch wallet</div>
        <p>Want to move to your own wallet — a browser extension, a hardware wallet, or anything else? Your purchases travel with you: they're tied to your Frehold keys, not this wallet. Connecting a new wallet here keeps your library and migrates your account.</p>
        <button class="ghost" id="btn-switch-wallet">Switch to another wallet…</button>
        <p class="hint" id="switch-result" style="display:none"></p>
      </div>
      <div class="statcard"><div class="statcard-head">Keys &amp; backup (this device)</div>
        <p>A backup file restores your whole library on any device. Just remember: anyone who has it can open everything you own, so keep it somewhere safe.</p>
        <div style="margin-top:.8rem;display:flex;gap:.7rem;flex-wrap:wrap">
          <button class="primary" onclick="window.exportKeys()">Export backup</button>
          <label class="ghost" style="display:inline-flex;align-items:center;cursor:pointer">
            Import backup<input type="file" id="import-keys" accept=".json"
              style="position:absolute;width:1px;height:1px;opacity:0">
          </label>
        </div>
        <div id="import-status" class="hint" style="margin-top:.6rem"></div>
      </div>
      <div class="statcard"><div class="statcard-head">Restore library from Arweave</div>
        <p>New device? Your decryption keys regenerate from your wallet signature — and this pulls your purchase list back from the permanent wrapped-key backups recorded with each sale.</p>
        <button class="ghost" style="margin-top:.6rem" onclick="window.restoreLibraryFromArweave()">Restore my purchases…</button>
        <div id="restore-status" class="hint" style="margin-top:.6rem"></div>
      </div>
      <div class="statcard"><div class="statcard-head">Library lock (theft protection)</div>
        ${keypairLocked()
          ? `<p>Keys are passphrase-sealed.</p>
             <button class="primary" style="margin-top:.6rem" onclick="window.unlockLibrary()">Unlock library</button>`
          : `<p>Seals your decryption keys behind a passphrase on this device.</p>
             <button class="ghost" style="margin-top:.6rem" onclick="window.lockLibrary()">Lock library</button>`}
      </div>
      <div class="statcard"><div class="statcard-head">Creators you follow</div>
        <p class="sub" style="margin:.3rem 0 .5rem">Following has its own tab now — your creators and their newest work live there.</p>
        <button class="ghost" style="font:inherit" onclick="window.show('following')">Open Following</button></div>
    </div>`;
  const sw = el.querySelector("#btn-switch-wallet");
  if (sw) sw.onclick = () => window.switchWalletFlow();

  // (removed: follow-chips fill — the acct-follows element was replaced by
  // the "Open Following" pointer, so this wrote to a dead node)
  document.querySelectorAll(".theme-btn").forEach((b) =>
    (b.onclick = () => { setTheme(b.dataset.theme); openDashTab("customize"); }));
  document.getElementById("import-keys").addEventListener("change", async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const st = document.getElementById("import-status");
    try { st.textContent = "Importing…"; await importKeys(f); st.textContent = ""; show("account"); }
    catch (err) { st.textContent = err.message === "cancelled" ? "" : "Import failed: " + err.message; }
  });
  try {
    const addr = await connectWallet();
    document.getElementById("acct-wallet").textContent = addr;
    const prof = await (await fetch(api("/profile/" + addr))).json();
    document.getElementById("acct-profile").textContent =
      prof.exists ? ("profile " + prof.profileId) : "no Frehold profile for this wallet yet";
  } catch (e) {
    document.getElementById("acct-wallet").textContent = ", ";
    document.getElementById("acct-profile").textContent = e.message;
  }
}

export async function renderDashboard() {
  const el = document.getElementById("dashboard");
  if (!state.walletAddr) {
    el.innerHTML = `<h1>Creator Studio</h1>
      <p class="sub">Sign in to use the studio — publishing is invite-only during beta, everything else is yours.</p>
      <button class="primary" style="margin-top:1rem" onclick="window.show('store')">Back to the store</button>`;
    return;
  }
  el.innerHTML = `
    <div class="studio-head">
      <h1>Creator Studio</h1>
      <span class="pill" id="studio-pill">…</span>
    </div>
    <div class="tabbar" id="studio-tabs">
      <button class="tab on" data-tab="overview">Overview</button>
      <button class="tab" data-tab="titles">Works</button>
      <button class="tab" data-tab="publish">Publish</button>
      <button class="tab" data-tab="collections">Collections</button>
      <button class="tab" data-tab="identity">Identity</button>
      <button class="tab" data-tab="taxes">Taxes</button>
      <button class="tab" data-tab="account">Account</button>
      <button class="tab" data-tab="customize">Customize</button>
    </div>

    <div class="tabpane" id="pane-overview">
      <div class="statrow" id="stat-top">
        <div class="stat"><span class="statnum" id="ov-sales">, </span><span class="statlab">Sales</span></div>
        <div class="stat"><span class="statnum" id="ov-earned">, </span><span class="statlab">Earned (USDC)</span></div>
        <div class="stat"><span class="statnum" id="ov-titles">, </span><span class="statlab">Works</span></div>
        <div class="stat"><span class="statnum" id="ov-followers">, </span><span class="statlab">Followers</span></div>
      </div>
      <div class="statcard">
        <div class="statcard-head">Sales · last 14 days</div>
        <div id="ov-chart" class="sparkwrap"></div>
        <div id="ov-bytitle" class="bytitle"></div>
      </div>
      <div id="ov-recent" class="statcard" style="margin-top:1rem"></div>
    </div>

    <div class="tabpane" id="pane-titles" hidden>
      <div id="dash-titles"><p class="sub">Loading…</p></div>
    </div>

    <div class="tabpane" id="pane-publish" hidden>
      <div id="pub-beta-gate" style="display:none;border:1px solid var(--border);border-radius:10px;padding:1.2rem 1.4rem;background:var(--surface)">
        <h2 style="font-size:1.05rem;margin:0 0 .4rem">Publishing is invite-only during beta</h2>
        <p class="sub" style="margin:0 0 .9rem">Your account, settings, library, and follows all work now. To publish your own work, request creator access — we review these daily during beta.</p>
        <button id="pub-apply-btn" class="primary" style="font:inherit" onclick="window.applyBetaCreator()">Apply for beta publishing</button>
        <span id="pub-apply-note" style="font-size:.78rem;color:var(--soft);margin-left:.6rem"></span>
      </div>
      <div class="dash-form" id="pub-form-body">
        <div class="dash-title-row"><h2 style="font-size:1.05rem;margin:0">Publish a title</h2></div>
        <label>Kind</label>
        <select id="pub-media">
          <option value="book">Text (book, story, guide)</option>
          <option value="music">Music</option>
          <option value="video">Film &amp; Video</option>
          <option value="art">Art &amp; Images</option>
        </select>
        <label>Title</label>
        <input type="text" id="pub-title" maxlength="80" placeholder="The Ember Archive">
        <label>Blurb</label>
        <textarea id="pub-blurb" rows="2" maxlength="280" placeholder="One or two sentences to draw people in."></textarea>
        <label>Price (USD)</label>
        <input type="number" id="pub-price" min="0" step="0.01" value="0.00">
        <label>Payout address <span class="opt">(optional, defaults to your wallet)</span></label>
        <input type="text" id="pub-payout" placeholder="0x…">
        <label>Resale royalty <span class="opt">(your cut of any resale, up to 10%)</span></label>
        <div style="display:flex;gap:.8rem;align-items:center">
          <input type="range" id="pub-royalty" min="0" max="10" step="1" value="5">
          <span id="pub-royalty-val" style="font-weight:600;min-width:3rem">5%</span>
        </div>
        <div id="pub-music-extra" style="display:none">
          <label>Tracklist <span class="opt">(one per line: filename::Track Name)</span></label>
          <textarea id="pub-tracks" rows="4" placeholder="01-intro.mp3::Intro&#10;02-hollow.mp3::Hollow"></textarea>
        </div>
        <label>Cover image <span class="opt">(optional — shown on your store listing)</span></label>
        <div id="pub-coverbox">No cover chosen — your work gets a generated gradient. Click to pick an image.</div>
        <input type="file" id="pub-cover" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" style="display:none">

        <div id="pub-feebox" style="border:1px solid var(--border);border-radius:10px;padding:.8rem 1rem;margin:.4rem 0;background:var(--wash);font-size:.9rem">
          <div style="display:flex;justify-content:space-between;align-items:baseline">
            <span style="font-weight:600">Publishing fee</span>
            <span id="pub-fee-receipt" style="font-family:ui-monospace,monospace;font-size:.85rem;color:var(--soft)">choose a file to see storage cost</span>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:.3rem">
            <span style="font-size:.78rem;color:var(--soft)">Your work is stored permanently on Arweave. You pay once, it's there forever.</span>
            <span title="Frehold covers storage costs up to 25MB per upload" style="cursor:help;font-size:.78rem;font-weight:600;color:var(--ink);border:1px solid var(--border);border-radius:50%;width:1.05rem;height:1.05rem;display:inline-flex;align-items:center;justify-content:center;background:var(--surface)">i</span>
          </div>
        </div>
        <div id="pub-filebox">Drop a file here or click to choose</div>
        <input type="file" id="pub-file" style="display:none">
        <button id="pub-preview-btn" class="ghost" style="margin-right:.5rem" onclick="window.previewPendingFile()">Preview &amp; edit</button>
        <button id="pub-submit" class="primary" onclick="window.publishTitle()">Publish</button>
        <span id="pub-status" style="font-size:.82rem;color:var(--soft)"></span>
      </div>
      <div id="pub-preview" hidden>
        <h3 style="font-size:.95rem;margin:1.2rem 0 .4rem">Preview — exactly what buyers will see</h3>
        <p class="hint" style="margin-bottom:.8rem">Rendered by the same markdown engine as the viewer: headings, bold/italic, lists, quotes, scene breaks (<code>---</code>). <code>[[Wikilinks]]</code> show as plain text. Edit the paragraphs below and the preview updates live.</p>
        <textarea id="pub-preview-edit" spellcheck="false"
          style="width:100%;min-height:12rem;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.82rem;padding:.7rem;border:1px solid var(--border);border-radius:8px;background:var(--surface);color:var(--ink);resize:vertical"></textarea>
        <div id="pub-preview-out" class="reader-body" style="border:1px solid var(--border);border-radius:8px;padding:1.2rem 1.5rem;background:var(--surface);max-height:26rem;overflow:auto;margin-top:.8rem"></div>
      </div>
    </div>

    <div class="tabpane" id="pane-collections" hidden>
      <div class="dash-form">
        <div class="dash-title-row"><h2 style="font-size:1.05rem;margin:0">New collection</h2></div>
        <label>Name</label>
        <input type="text" id="col-name" maxlength="80" placeholder="The Abyss Saga">
        <label>Description <span class="opt">(optional)</span></label>
        <input type="text" id="col-blurb" maxlength="200" placeholder="What ties these works together?">
        <label>Your works</label>
        <div id="col-titles" class="picklist"></div>
        <label>Bundle discount <span class="opt">(0–90%, applied to the whole set)</span></label>
        <div style="display:flex;gap:.8rem;align-items:center">
          <input type="range" id="col-pct" min="0" max="90" step="5" value="20">
          <span id="col-pct-val" style="font-weight:600;min-width:3rem">20%</span>
        </div>
        <button class="primary" onclick="window.saveCollectionUI()">Save collection</button>
      </div>
      <div id="col-list"></div>
    </div>

    <div class="tabpane" id="pane-identity" hidden>
      <div class="dash-form">
        <div class="dash-title-row"><h2 style="font-size:1.05rem;margin:0">Public identity</h2></div>
        <p class="sub" style="margin-bottom:.8rem">How people see you. Artist names and stage names welcome.</p>
        <label>Display name</label>
        <input type="text" id="prof-name" maxlength="60" placeholder="Your name">
        <label>Tagline <span class="opt">(optional)</span></label>
        <input type="text" id="prof-tagline" maxlength="200" placeholder="One line people will remember">
        <button class="primary" onclick="window.saveProfileUI()">Save</button>
        <button class="ghost" style="margin-left:.5rem" onclick="window.creatorPage(state_walletAddr())">View public page</button>
        <button class="ghost" style="margin-left:.5rem" onclick="window.startStudioTour(true)">Replay tour</button>
      </div>
    </div>

    <div class="tabpane" id="pane-taxes" hidden>
      <div class="dash-form">
        <div class="dash-title-row"><h2 style="font-size:1.05rem;margin:0">Taxes &amp; your earnings</h2></div>
        <p class="sub" style="margin-bottom:.9rem">You get paid in USDC. In most countries that changes how earnings are taxed compared with bank deposits. Here's what we can honestly tell you — and what only a professional can.</p>

        <label>The honest summary</label>
        <p class="sub" style="line-height:1.5">USDC is a stablecoin — its dollar value barely moves — but tax authorities generally treat it as <b>property, not currency</b>. Selling your work for USDC can be a taxable event in itself (you received property worth the sale price), and <i>spending or converting</i> USDC later (to dollars, to another token, on a card) can be a second one, with gain or loss measured from when you received it. For a stablecoin that's usually pennies of difference — but it's paperwork.</p>

        <label style="margin-top:1rem">What this means in practice (US example)</label>
        <p class="sub" style="line-height:1.5">A $10 sale is generally ~$10 of ordinary income at the moment you're paid in USDC. If you hold the USDC for a year and it drifts to $10.02, cashing out may produce a ~$0.02 capital gain. Track: (1) date received, (2) USDC amount, (3) dollar value at receipt — your <a href="#" onclick="return false" id="tax-ledger-link">earnings ledger</a> records all three. Tools like CoinTracker, Koinly or TokTax ingest those records directly.</p>

        <label style="margin-top:1rem">What Frehold does &amp; doesn't do</label>
        <p class="sub" style="line-height:1.5">
          &#10003;&nbsp; Every payout is recorded permanently, with timestamps and amounts, in your earnings ledger — exportable.<br>
          &#10003;&nbsp; Payments go straight from buyer to you. Frehold never holds your money (and takes its fee at the moment of sale), so there's no platform 1099-K position to worry about from us — the chain is your record.<br>
          &#10007;&nbsp; We are not tax advisors. This is general information, not advice. Rules vary by country, change often, and stablecoin-specific guidance is actively evolving — hopefully toward simplicity. For anything material, talk to an accountant who has seen crypto before.
        </p>

        <label style="margin-top:1rem">Keeping clean records (the 10-minute habit)</label>
        <p class="sub" style="line-height:1.5">Once a month: export your earnings ledger (Royalties tab), note the USDC price that day (for stablecoins, the dollar value you received is the anchor number), save both. That's the entire burden. At year-end, hand the file to your accountant or upload it to a crypto tax tool. Because your earnings are on-chain, <b>you can always reconstruct history even if you lose your local files</b> — permanence is good bookkeeping.</p>
        <div class="statcard"><div class="statcard-head">Revenue records (CSV)</div>
          <p class="hint" style="margin-bottom:.6rem">Every completed sale — date, work, gross, platform fee, net, and the on-chain transaction. Downloadable for your accountant or any crypto tax tool. Records come straight from the payment ledger; nothing is estimated.</p>
          <button class="ghost" onclick="window.exportRevenue()">Download revenue CSV</button>
        </div>
      </div>
      </div>
      <div class="tabpane" id="pane-account" hidden></div>
      <div class="tabpane" id="pane-customize" hidden>      <div class="statcard"><div class="statcard-head">Appearance</div>
        <p class="hint" style="margin-bottom:.6rem">Theme applies on this device. Frehold stays quietly out of the way.</p>
        <div style="display:flex;gap:.5rem;flex-wrap:wrap">
          ${THEMES.map((t) =>
            `<button class="ghost theme-btn" data-theme="${t}" style="${getTheme() === t ? "font-weight:700;border-color:var(--accent)" : ""}">${t[0].toUpperCase() + t.slice(1)}</button>`).join("")}
        </div>
      </div>
      </div>`;


  // Tab switching
  el.querySelectorAll("#studio-tabs .tab").forEach((b) => {
    b.onclick = () => {
      el.querySelectorAll("#studio-tabs .tab").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
      el.querySelectorAll(".tabpane").forEach((p) => (p.hidden = true));
      el.querySelector("#pane-" + b.dataset.tab).hidden = false;
      if (b.dataset.tab === "account" && !el.querySelector("#pane-account").dataset.rendered) {
        el.querySelector("#pane-account").dataset.rendered = "1";
        renderAccount();
      }
      if (b.dataset.tab === "customize") {
        document.querySelectorAll(".theme-btn").forEach((tb) =>
          (tb.onclick = () => { setTheme(tb.dataset.theme); openDashTab("customize"); }));
      }
    };
  });
  const pct = document.getElementById("col-pct");
  if (pct) pct.oninput = () =>
    (document.getElementById("col-pct-val").textContent = pct.value + "%");
  const roy = document.getElementById("pub-royalty");
  if (roy) roy.oninput = () =>
    (document.getElementById("pub-royalty-val").textContent = roy.value + "%");
  const kindSel = document.getElementById("pub-media");
  if (kindSel) kindSel.onchange = () => {
    document.getElementById("pub-music-extra").style.display =
      kindSel.value === "music" ? "block" : "none";
  };

  // Cover picker: optional image, stored via the upload form.
  const coverbox = document.getElementById("pub-coverbox");
  const coverInput = document.getElementById("pub-cover");
  const syncCoverbox = () => {
    const f = window.PENDING_COVER;
    coverbox.classList.toggle("has", !!f);
    if (f) {
      const url = URL.createObjectURL(f);
      coverbox.innerHTML = `<img src="${url}" alt="cover preview" style="max-height:56px;max-width:100%;border-radius:6px"> <b>${escapeHtml(f.name)}</b> <small>(${(f.size/1024).toFixed(0)} KB — click to change)</small>`;
    } else coverbox.textContent = "No cover chosen — your work gets a generated gradient. Click to pick an image.";
  };
  coverbox.onclick = () => coverInput.click();
  coverbox.ondragover = (e) => { e.preventDefault(); coverbox.classList.add("drag"); };
  coverbox.ondragleave = () => coverbox.classList.remove("drag");
  coverbox.ondrop = (e) => {
    e.preventDefault(); coverbox.classList.remove("drag");
    const f = e.dataTransfer.files[0] ?? null;
    if (!f) return;
    if (f.size > 2_000_000) { msg("Cover too large — 2 MB max."); return; }
    window.PENDING_COVER = f; syncCoverbox();
  };
  coverInput.addEventListener("change", (e) => {
    const f = e.target.files[0] ?? null;
    if (f && f.size > 2_000_000) { msg("Cover too large — 2 MB max."); e.target.value = ""; return; }
    window.PENDING_COVER = f; syncCoverbox();
  });
  syncCoverbox();

  const filebox = document.getElementById("pub-filebox");
  const fileInput = document.getElementById("pub-file");
  const syncFilebox = () => {
    filebox.classList.toggle("has", !!window.PENDING_FILE);
    filebox.innerHTML = window.PENDING_FILE
      ? `<b>${escapeHtml(window.PENDING_FILE.name)}</b><br><small>${(window.PENDING_FILE.size/1024).toFixed(1)} KB. click to change</small>`
      : `Drop a file here or click to choose`;
    syncFeeReceipt();
  };
  // Publishing fee receipt: live Arweave storage estimate from the actual
  // file size. Frehold covers everything up to 25MB, so the "You pay" line
  // is $0.00 unless a future policy changes — the receipt format stays
  // honest either way. Worded as one-time/permanent per copy doctrine.
  const syncFeeReceipt = () => {
    const el = document.getElementById("pub-fee-receipt");
    if (!el) return;
    const f = window.PENDING_FILE;
    if (!f) { el.textContent = "choose a file to see storage cost"; el.style.color = "var(--soft)"; return; }
    // ~500 bytes base + $6/TiB-ish Arweave pricing: a conservative ~$0.000006/KB
    const estUsd = Math.max(0.01, (f.size / 1024) * 0.000006 + 0.01);
    const cover = Math.min(estUsd, 25);
    const you = Math.max(0, estUsd - cover);
    el.style.color = "var(--ink)";
    el.innerHTML =
      `Storage: $${estUsd.toFixed(2)} · Frehold covers: −$${(estUsd - you).toFixed(2)} · You pay: ` +
      (you === 0
        ? `<b style="color:#2e7d4f">$0.00</b> <span style="color:var(--soft)">— one-time, stored forever</span>`
        : `<b>$${you.toFixed(2)}</b>`);
  };
  syncFeeReceipt();
  filebox.onclick = () => fileInput.click();
  filebox.ondragover = (e) => { e.preventDefault(); filebox.classList.add("drag"); };
  filebox.ondragleave = () => filebox.classList.remove("drag");
  filebox.ondrop = (e) => {
    e.preventDefault();
    filebox.classList.remove("drag");
    window.PENDING_FILE = e.dataTransfer.files[0] ?? null;
    syncFilebox();
  };
  fileInput.addEventListener("change", (e) => {
    window.PENDING_FILE = e.target.files[0] ?? null;
    PREVIEW_LIVE = null; window.PREVIEW_TEXT_OVERRIDE = null;   // new file: fresh preview session
    syncFilebox();
  });

  // Load tab data (non-blocking)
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
  })();

  // BETA PUBLISH GATE (auditor design): the tab shell ALWAYS renders — only
  // the Publish form is gated, via the public read-only
  // GET /api/creator/status/:wallet. Publishing enforcement itself stays
  // server-side (isAuthorizedCreator); this is UI honesty, not a lock.
  try {
    const sr = await fetch(api("/api/creator/status/" + state.walletAddr));
    const sj = await sr.json().catch(() => ({ authorized: true }));
    if (sr.ok && !sj.authorized) {
      const gate = document.getElementById("pub-beta-gate");
      const form = document.getElementById("pub-form-body");
      if (gate) gate.style.display = "block";
      if (form) form.style.display = "none";
    }
  } catch { /* status check unreachable: fail open, server still enforces */ }

  // "Apply for beta publishing": routes the request through the REAL signup
  // pipeline (/api/beta/signup with role=creator) — the exact rows the ops
  // dashboard lists under "pending signups" and that ops approve/deny.
  window.applyBetaCreator = async () => {
    const btn = document.getElementById("pub-apply-btn");
    const note = document.getElementById("pub-apply-note");
    if (btn) btn.disabled = true;
    const email = state.invisible ? state.invisible.email : null;
    try {
      let reqEmail = email;
      let penName = (state.penName ?? "").trim();
      if (!reqEmail) {
        // Wallet-only account: we need a contact address to register the
        // application. One prompt, then submit.
        reqEmail = await themedPrompt("", "", {
          label: "Request beta publishing",
          hint: "Enter your email so we can reach you about creator access:",
          type: "email", okText: "Apply" });
        if (!reqEmail || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(reqEmail)) {
          if (note) note.textContent = "A valid email is needed to apply.";
          if (btn) btn.disabled = false;
          return;
        }
      }
      if (!penName) {
        const ans = await themedPrompt("", "", {
          label: "Request beta publishing",
          hint: "The pen name your work will appear under:",
          okText: "Apply" });
        if (!ans) { if (btn) btn.disabled = false; return; }
        penName = ans.trim().slice(0, 60);
      }
      const r = await fetch(api("/api/beta/signup"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: reqEmail, penName, role: "creator" }),
      });
      const j = await r.json().catch(() => ({}));
      if (note) note.textContent = r.ok
        ? "Applied ✓ — we'll email " + reqEmail + " when publishing is enabled for your account."
        : "Couldn't submit (" + (j.error ?? r.status) + ") — try again in a moment.";
      if (!r.ok && btn) btn.disabled = false;
    } catch { if (note) note.textContent = "Couldn't reach the server — try again in a moment."; if (btn) btn.disabled = false; }
  };

  // First-time creators get the guided tour.
  setTimeout(() => startStudioTour(), 400);
}

// Loads the Overview stats (auto: no signature needed for counts from catalog;
// earnings still sig-gated and lazy via button).
async function studioOverview() {
  try {
    const cat = await (await fetch(api("/api/catalog"))).json();
    const mine = cat.titles.filter((t) =>
      (t.creatorAddress ?? "").toLowerCase() === state.walletAddr.toLowerCase());
    document.getElementById("ov-titles").textContent = mine.length;
    document.getElementById("ov-sales").textContent = ", ";
    document.getElementById("ov-earned").textContent = ", ";
    document.getElementById("ov-recent").innerHTML =
      `<div class="statcard-head">Royalties</div>
       <p class="sub" style="margin-top:.6rem">When someone buys your work, the money goes straight to your wallet. No waiting, no minimum.</p>
       <button class="primary" style="margin-top:.8rem" onclick="window.loadEarnings()">Load sales & royalties</button>
       <div id="earnings-box"></div>`;
  } catch {}
}

async function studioTitles() {
  try {
    const r = await fetch(api("/api/creator/titles/" + state.walletAddr));
    // 403 = wallet not on the creator allowlist yet (beta): that's "no works
    // yet" for this dashboard, not an error state (auditor note).
    const j = r.status === 403 ? { titles: [] } : await r.json();
    const box = document.getElementById("dash-titles");
    if (!j.titles?.length) { box.innerHTML = `<p class="sub">Nothing published yet. The Publish tab is ready when you are.</p>`; return; }
    box.innerHTML = j.titles.map((t) => `
      <div class="librow">
        <div class="thumb" style="${t.coverUrl ? "padding:0" : coverStyle(t.title)}">${t.coverUrl ? `<img src="${api(t.coverUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">` : initial(t.title)}</div>
        <div class="meta"><b>${escapeHtml(t.title)}</b>
          <span>$${t.priceUsd.toFixed(2)} · live on the store${t.edition ? ` · edition ${t.edition}` : ""}</span></div>
        <div class="rowbtns">
          <button class="primary" onclick="window.editUI('${t.id}')">Edit</button>
          <button class="ghost" onclick="window.viewOwn('${t.id}')" title="Open your own work — no purchase, no library entry">View</button>
          <button class="ghost" onclick="window.backupOwn('${t.id}')" title="Download an encrypted master copy — decryptable by your wallet anywhere">Backup</button>
          <button class="ghost" onclick="window.updateEditionUI('${t.id}')" title="Publish a new edition — buyers keep old copies and can update free">Update</button>
          <button class="ghost" onclick="window.creatorPage('${(t.creatorAddress ?? state.walletAddr).toLowerCase()}')">Public page</button>
        </div>
      </div>`).join("");
  } catch (e) {
    document.getElementById("dash-titles").innerHTML = `<p class="sub">Couldn't load titles: ${escapeHtml(e.message)}</p>`;
  }
}

async function studioCollections() {
  const wrap = document.getElementById("col-titles");
  try {
    const r = await fetch(api("/api/creator/titles/" + state.walletAddr));
    const j = r.status === 403 ? { titles: [] } : await r.json();
    wrap.innerHTML = (j.titles || []).map((t) =>
      `<label class="pickitem"><input type="checkbox" value="${t.id}">
        <span>${escapeHtml(t.title)}</span><span class="opt">$${t.priceUsd.toFixed(2)}</span></label>`).join("")
      || `<p class="sub">Publish a title first.</p>`;
  } catch {}
  await renderCollectionsList();
}

window.state_walletAddr = () => state.walletAddr;

// ---- Dashboard self-service UI handlers ----
window.saveProfileUI = async () => {
  try {
    await saveProfile(document.getElementById("prof-name").value.trim(),
      document.getElementById("prof-tagline").value.trim() || undefined);
    // Update the top-right button with the (possibly new) pen name.
    const { refreshHeaderIdentity } = await import("./wallet.js?v={{BUILD_STAMP}}");
    await refreshHeaderIdentity(state_walletAddr());
    msg("Saved. Your public page and the store now show your name.");
  } catch (e) { alert(e.message); }
};

window.editUI = async (id) => {
  try {
    let t = null;
    try {
      const r = await fetch(api("/api/creator/titles/" + state.walletAddr));
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      t = (j.titles ?? []).find(x => x.id === id);
      if (!t) throw new Error("not in your works list");
    } catch (e) { msg("Could not load that work: " + e.message); return; }
    if (!t) { msg("Could not load that work."); return; }
    const res = await themedForm({
      heading: "Edit work",
      doctrine: "Buyers' copies are untouched — edits change the store listing only.",
      submitLabel: "Save changes",
      coverPreviewUrl: t.coverUrl ? api("/api/title/" + id + "/cover") : null,
      fields: [
        { name: "title", label: "Title", type: "text", value: t.title ?? "" },
        { name: "blurb", label: "Blurb", type: "textarea", value: t.blurb ?? "",
          hint: "Shown on the store card. Max 500 characters." },
        { name: "price", label: "Price (USD)", type: "number", value: String(t.priceUsd ?? ""),
          hint: "Prices only ever change because you changed them." },
      ],
    });
    if (!res) return; // cancelled
    const dayWin = Math.floor(Date.now() / 86_400_000);
    const payload = { __messagePrefix: "frehold-update:v1:", __win: dayWin, titleId: id };
    if (res.title !== (t.title ?? "")) payload.title = res.title;
    if (res.blurb !== (t.blurb ?? "")) payload.blurb = res.blurb;
    const pNum = parseFloat(res.price);
    if (!isNaN(pNum) && pNum !== t.priceUsd) payload.priceUsd = pNum;
    if (res.coverDataUrl) payload.coverDataUrl = res.coverDataUrl;
    if (!Object.keys(payload).filter(k => k !== "titleId" && !k.startsWith("__")).length) {
      msg("Nothing changed."); return;
    }
    const { signedCall } = await import("./followsync.js?v={{BUILD_STAMP}}");
    const j = await signedCall("/api/creator/update", payload);
    if (j.ok) { msg("Saved: " + (j.changed ?? []).join(", ") + "."); studioTitles(); }
    else msg("Update failed: " + (j.error ?? "unknown"));
  } catch (e) { msg("Edit failed: " + (e.message ?? e)); }
};

window.switchWalletFlow = async () => {
  try {
    // 1. Save current library snapshot before anything changes.
    const lib = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
    const prevAddr = state.walletAddr;
    // 2. Open wallet modal so user picks/connects the new wallet.
    const { openWalletModal, connectWallet, connectInjected, refreshHeaderIdentity } = await import("./wallet.js?v={{BUILD_STAMP}}");
    openWalletModal();
    // The modal handles connection; watch for state.walletAddr to change.
    const poll = setInterval(() => {
      if (state.walletAddr && state.walletAddr.toLowerCase() !== (prevAddr ?? "").toLowerCase()) {
        clearInterval(poll);
        (async () => {
          // 3. Restore library entries under the new identity (they're keyed by
          // content keypair, so they survive; merge any existing).
          const cur = JSON.parse(localStorage.getItem("frehold.library") ?? "[]");
          for (const r of lib) if (!cur.some(e => JSON.stringify(e) === JSON.stringify(r))) cur.push(r);
          localStorage.setItem("frehold.library", JSON.stringify(cur));
          // 4. Tell the server (migration journal — tracked, reversible, auditable).
          try {
            const m = "frehold-migrate:v1:" + prevAddr.toLowerCase() + ":" + state.walletAddr.toLowerCase() + ":" + Math.floor(Date.now() / 3_600_000);
            const { requestWithTimeout } = await import("./wallet.js?v={{BUILD_STAMP}}");
            const sig = await requestWithTimeout(state.provider, "personal_sign", [m, state.walletAddr], 60000, "confirming");
            await fetch(api("/api/account/migrate"), {
              method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ from: prevAddr, to: state.walletAddr, sig, message: m }) });
          } catch (e) { /* journal write best-effort; library is client-authoritative */ }
          // 5. Refresh UI.
          refreshHeaderIdentity();
          const hint = document.getElementById("switch-result");
          if (hint) { hint.style.display = ""; hint.textContent = "Migration complete — your purchases and library came with you."; }
          msg("Wallet switched. Your library travels with you.");
        })();
      }
    }, 500);
    setTimeout(() => clearInterval(poll), 10 * 60 * 1000);
  } catch (e) { msg("Switch failed: " + (e.message ?? e)); }
};

window.exportRevenue = async () => {
  try {
    const { acquireSession } = await import("./followsync.js?v={{BUILD_STAMP}}");
    const { requestWithTimeout } = await import("./wallet.js?v={{BUILD_STAMP}}");
    let sess = null;
    try { sess = await acquireSession(state.walletAddr); } catch {}
    // (acquireSession rides the unified 12h identity session — silent when alive.)
    let url = api("/api/creator/revenue/" + state.walletAddr);
    const params = [];
    if (sess) {
      params.push(`sessionSig=${encodeURIComponent(sess.sig)}`);
      params.push(`sessionMsg=${encodeURIComponent(sess.msg)}`);
    } else if (state.provider) {
      // No valid session: fall back to a one-off signed request.
      const m = "frehold-revenue:v1:" + state.walletAddr.toLowerCase() + ":" + Math.floor(Date.now() / 86_400_000);
      const sig = await requestWithTimeout(state.provider, "personal_sign", [m, state.walletAddr], 60000, "confirmation");
      params.push(`sig=${encodeURIComponent(sig)}`);
      params.push(`msg=${encodeURIComponent(m)}`);
    } else { msg("Sign in first."); return; }
    const r = await fetch(url + "?" + params.join("&"));
    if (!r.ok) { msg("Export failed: " + r.status); return; }
    const blob = await r.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "frehold-revenue.csv";
    a.click();
    URL.revokeObjectURL(a.href);
    msg("Revenue CSV downloaded.");
  } catch (e) { msg("Export failed: " + (e.message ?? e)); }
};

window.renameUI = async (id) => {
  const row = await (await fetch(api("/api/creator/titles/" + state.walletAddr))).json().catch(() => ({ titles: [] }));
  const t = (row.titles ?? []).find((x) => x.id === id);
  const current = t?.title ?? "";
  const nt = await themedPrompt("", current, { label: "Rename title", hint: "Buyers' copies are untouched — this changes the store listing.", okText: "Rename" });
  if (!nt || nt === current) return;
  try {
    await renameTitle(id, nt);
    studioTitles();
  } catch (e) { alert(e.message ?? String(e)); }
};

window.repriceUI = async (titleId, current) => {
  const inp = await themedPrompt("", String(current), {
    label: "New price (USD)",
    hint: "You can reprice anytime — prices only ever change because you changed them.",
    okText: "Set price", type: "number" });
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
    const r = await fetch(api("/api/collections"));
    const { collections } = await r.json();
    const mine = collections.filter((c) =>
      (c.creatorAddress ?? "").toLowerCase() === myAddress()?.toLowerCase?.());
    box.innerHTML = mine.length ? mine.map((c) =>
      `<div class="meta"><b>${escapeHtml(c.name)}</b>
        <span>${c.titles.length} titles · ${c.bundlePct}% bundle discount · live on the store</span></div>`
    ).join("") : `<p class="sub">No collections yet. Make one from the form above.</p>`;
  } catch { box.innerHTML = ""; }
}

// ---- Public creator page (#/creator/<address>) ----
export async function renderCreatorPage(addr) {
  const el = document.getElementById("view-creator");
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  el.classList.add("active");
  let data = { titles: [] };
  try {
    const r = await fetch(api("/api/creator/titles/" + addr));
    if (!r.ok) throw new Error("creator not found");
    data = await r.json();
  } catch {
    el.innerHTML = `<h1 class="serif">Creator not found</h1>
      <p class="sub">No creator page at this address.</p>
      <button class="ghost" style="margin-top:1rem" onclick="window.show('store')">Back to the store</button>`;
    return;
  }
  const name = data.name || "Unnamed creator";
  const tagline = data.tagline
    ? `<p class="sub" style="margin-bottom:.4rem">${eh(data.tagline)}</p>`
    : "";
  const following = isFollowing(addr);
  el.innerHTML = `
    <div class="creator-head">
      <div class="cover serif" style="width:72px;height:72px;font-size:2.2rem;display:flex;align-items:center;justify-content:center;color:#fff;background:${avatarGradient(addr.toLowerCase())}">${eh(initial(name))}</div>
      <div style="flex:1">
        <h1 class="serif" style="font-size:1.8rem">${eh(name)}</h1>
        ${tagline}
      </div>
      <button class="followbtn${following ? " on" : ""}" id="creator-follow"
        onclick="window.toggleFollow('${addr.toLowerCase()}','${eh(name).replace(/'/g, "&#39;")}')">
        ${following ? "Following" : "Follow"}</button>
    </div>
    <div class="label" style="margin-top:1.6rem">Works <span class="count">${data.titles.length || ""}</span></div>
    ${data.titles.length ? `<div class="grid">${data.titles.map((t) =>
      titleCard(t)).join("")}</div>`
      : `<p class="sub">No published works yet.</p>`}
    <button class="ghost" style="margin-top:1.6rem" onclick="window.show('store')">Back to the store</button>`;
}


// ---- Publish preview: same markdown engine as the reader -----------------
let PREVIEW_LIVE = null;
window.previewPendingFile = async function previewPendingFile() {
  const box = document.getElementById("pub-preview");
  const edit = document.getElementById("pub-preview-edit");
  const out = document.getElementById("pub-preview-out");
  if (!window.PENDING_FILE && !PREVIEW_LIVE) {
    out.innerHTML = "<p class=\"hint\">Choose a file above first.</p>";
    box.hidden = false;
    return;
  }
  box.hidden = false;
  if (window.PENDING_FILE && !PREVIEW_LIVE) {
    // First preview of this file: load its text (editable from here)
    try {
      PREVIEW_LIVE = await window.PENDING_FILE.text();
    } catch (e) {
      out.innerHTML = "<p class=\"hint\">Could not read file: " + escapeHtml(e.message ?? String(e)) + "</p>";
      return;
    }
    edit.value = PREVIEW_LIVE;
  }
  const render = () => {
    PREVIEW_LIVE = edit.value;
    // Any change makes the edited text authoritative for publishing
    window.PREVIEW_TEXT_OVERRIDE = edit.value;
    out.innerHTML = readerParagraphs(edit.value);
  };
  render();
  if (!edit.dataset.bound) {
    edit.addEventListener("input", () => setTimeout(render, 0));
    edit.dataset.bound = "1";
  }
  out.scrollIntoView({ behavior: "smooth", block: "nearest" });
};
