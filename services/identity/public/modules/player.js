// Full media experience: reader with typography + progress, audio player with
// transport controls + playlist, video player. Ownership framing stays quiet:
// the platform's job ends at handing you the bytes.

import { escapeHtml, coverStyle } from "./helpers.js?v={{BUILD_STAMP}}";
// Note: no import from read.js (would be a cycle). window.renderLibraryAsync
// is bound in main.js and survives.

const esc = escapeHtml;
const LS_KEY = "frehold.reader.prefs";
const POS_KEY = (tid) => "frehold.reader.pos." + tid;

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) ?? {}; } catch { return {}; }
}
function savePrefs(p) { localStorage.setItem(LS_KEY, JSON.stringify(p)); }

/* ============================== READER ============================== */

export async function openReader(el, receipt, plaintext) {
  const text = new TextDecoder().decode(plaintext);
  const tid = receipt.titleId ?? receipt.title ?? "x";
  const prefs = loadPrefs();

  const THEMES = {
    paper: { bg: "#faf9f6", fg: "#16131c", soft: "#7a7488", swatch: "#faf9f6" },
    sepia: { bg: "#f4ecd8", fg: "#5b4636", soft: "#9b8a6f", swatch: "#f4ecd8" },
    night: { bg: "#14121a", fg: "#d8d4e0", soft: "#8f88a3", swatch: "#14121a" },
  };
  const t = THEMES[prefs.theme ?? "paper"] ?? THEMES.paper;
  const fontSize = prefs.fontSize ?? 18;
  const lineHeight = prefs.lineHeight ?? 1.7;
  const widthRem = prefs.widthRem ?? 42;
  const serif = !!prefs.serif;

  // Position memory: FRACTION through the document, not pixels — pixel
  // offsets lie the moment font size or screen changes. Fraction is what
  // real ereaders store, approximated.
  const posFrac = (() => {
    const v = Number(localStorage.getItem(POS_KEY(tid)) ?? -1);
    return v >= 0 && v <= 1 ? v : null;
  })();
  const bmKey = "frehold.bm." + tid;
  const loadBm = () => { try { return JSON.parse(localStorage.getItem(bmKey)) ?? []; } catch { return []; } };

  // Read-time estimate: ~220 wpm, ereader-style "minutes left".
  const totalWords = text.split(/\s+/).length;

  el.innerHTML = `
    <div class="reader-shell" style="--r-bg:${t.bg};--r-fg:${t.fg};--r-soft:${t.soft};--r-col:${widthRem / 2}rem;background:${t.bg};color:${t.fg}">
      <div class="readertop" id="reader-chrome">
        <h1 style="margin:0;color:${t.fg};font-size:1.05rem">${esc(receipt.title ?? "Untitled")}</h1>
        <div class="reader-tools" style="color:${t.fg}">
          <button class="ghost rtool" data-drawer="contents" title="Contents">&#9776;</button>
          <button class="ghost rtool" data-drawer="bookmarks" title="Bookmarks">&#9733;</button>
          <button class="ghost rtool" data-drawer="settings" title="Display settings" style="font-weight:700">Aa</button>
          <button class="ghost" onclick="window.renderLibraryAsync()">Library</button>
        </div>
      </div>
      <div class="reader-drawer" id="reader-drawer" hidden></div>
      <div class="progress-rail"><div class="progress-fill" id="reader-progress"></div>
        <div id="reader-pct" class="reader-pct" style="color:${t.soft}"></div></div>
      <article class="reader-body" id="reader-body"
        style="font-size:${fontSize}px;line-height:${lineHeight};color:${t.fg};max-width:${widthRem}rem;font-family:${serif ? "Georgia, 'Times New Roman', serif" : "inherit"}">${readerParagraphs(text)}</article>
    </div>`;

  const body = el.querySelector("#reader-body");
  const drawer = el.querySelector("#reader-drawer");
  const fill = el.querySelector("#reader-progress");
  const pctEl = el.querySelector("#reader-pct");

  // Build heading outline once (h1-h3 from rendered content)
  const heads = [...body.querySelectorAll("h1,h2,h3")].map((h, i) => {
    h.id = "rh-" + i;
    return { lvl: h.tagName, txt: h.textContent.trim(), id: h.id };
  });

  const wordsToMin = (w) => Math.max(1, Math.round(w / 220));

  // Page-level scrolling: the article scrolls WITH the page (like every
  // major ereader web app). A nested scrollbar inside the shell read as
  // "strange format" — two scrollbars, thumb confusion, mobile jank.
  const readSpan = () => Math.max(1, body.offsetHeight - window.innerHeight);
  const readFrac = () => {
    const top = body.getBoundingClientRect().top;
    return Math.min(1, Math.max(0, -top / readSpan()));
  };
  const syncProgress = () => {
    const frac = readFrac();
    fill.style.width = (frac * 100).toFixed(1) + "%";
    const left = Math.round(totalWords * (1 - frac));
    pctEl.textContent =
      Math.round(frac * 100) + "%" + (left > 200 ? " \u00b7 " + wordsToMin(left) + " min left" : "");
    // Fraction-anchored position memory (survives font-size/screen changes)
    localStorage.setItem(POS_KEY(tid), String(frac.toFixed(4)));
  };
  window.addEventListener("scroll", throttle(syncProgress, 150), { passive: true });
  window.addEventListener("resize", throttle(syncProgress, 200));

  const scrollTo = (top) => window.scrollTo({ top, behavior: "smooth" });
  const pageBy = (dir) => {
    const step = window.innerHeight * 0.9;
    window.scrollBy({ top: dir * step, behavior: "smooth" });
  };

  // ---- drawers: contents / bookmarks / settings ----
  const closeDrawer = () => { drawer.hidden = true; drawer.innerHTML = ""; };
  const renderDrawer = (which) => {
    if (!drawer.hidden && drawer.dataset.which === which) return closeDrawer();
    drawer.dataset.which = which;
    drawer.hidden = false;
    const soft = t.soft, fg = t.fg;
    if (which === "contents") {
      drawer.innerHTML = heads.length
        ? `<div class="rd-h">Contents</div>` + heads.map((h) =>
            `<div class="rd-item" data-jump="${h.id}" style="padding-left:${(Number(h.tagName[1]) - 1) * 0.9}rem">${esc(h.txt)}</div>`).join("")
        : `<div class="rd-h">Contents</div><div class="rd-empty" style="color:${soft}">No headings in this work.</div>`;
    }
    if (which === "bookmarks") {
      const bms = loadBm();
      drawer.innerHTML = `<div class="rd-h">Bookmarks</div>` +
        `<div class="rd-item" data-badd="1" style="color:var(--accent);font-weight:600">\u002B Bookmark this spot</div>` +
        (bms.length ? bms.map((b, i) =>
          `<div class="rd-item" style="display:flex;justify-content:space-between;gap:.6rem">
             <span data-bjump="${i}" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.snippet)}</span>
             <span data-bdel="${i}" style="color:${soft};flex:none">\u2715</span></div>`).join("")
          : `<div class="rd-empty" style="color:${soft}">No bookmarks yet \u2014 tap the star button while reading to add one at your place.</div>`);
    }
    if (which === "settings") {
      // Settings render IN the reading theme (colors invert with night mode),
      // with big tap targets, live previews, and human names. Values save on
      // tap; the reader repaints around you without losing your place.
      const seg = (group, cur, opts) => opts.map(([v, label, style]) =>
        `<button class="rd-seg${String(cur) === String(v) ? " rd-on" : ""}" data-${group}="${v}"
          style="${style || ""}">${label}</button>`).join("");
      const sizeLabel = fontSize <= 16 ? "Small" : fontSize >= 24 ? "Large" : "Medium";
      drawer.innerHTML = `
        <div class="rd-h">Reading settings</div>
        <div class="rd-block">
          <div class="rd-lab">Text size</div>
          <div class="rd-segrow">
            ${seg("act", "", [["size-down", "A\u2212"]])}
            <span class="rd-val" style="font-size:${Math.min(fontSize, 22)}px">${sizeLabel}</span>
            ${seg("act", "", [["size-up", "A+"]])}
          </div>
        </div>
        <div class="rd-block">
          <div class="rd-lab">Line spacing</div>
          <div class="rd-segrow">${seg("lh", lineHeight, [[1.5, "Tight"], [1.7, "Normal"], [1.9, "Relaxed"], [2.1, "Airy"]])}</div>
        </div>
        <div class="rd-block">
          <div class="rd-lab">Text width</div>
          <div class="rd-segrow">${seg("w", widthRem, [[34, "Narrow"], [42, "Normal"], [56, "Wide"]])}</div>
        </div>
        <div class="rd-block">
          <div class="rd-lab">Typeface</div>
          <div class="rd-segrow">${seg("serif", serif ? "1" : "0", [[1, "Serif", "font-family:Georgia,serif"], [0, "Sans-serif"]])}</div>
        </div>
        <div class="rd-block">
          <div class="rd-lab">Color</div>
          <div class="rd-segrow">${Object.entries(THEMES).map(([k, th]) =>
            `<button class="rd-theme${(prefs.theme ?? "paper") === k ? " rd-on" : ""}" data-theme="${k}"
               style="background:${th.bg};color:${th.fg};border:1px solid ${fg === th.fg ? soft : "transparent"}">${k === "night" ? "Night" : k === "sepia" ? "Sepia" : "Paper"}</button>`).join("")}</div>
        </div>
        <div class="rd-note" style="color:${soft}">Changes save as you tap.</div>`;
    }
  };

  // ---- drawer + toolbar wiring ----
  el.querySelectorAll(".rtool").forEach((b) => (b.onclick = () => renderDrawer(b.dataset.drawer)));
  drawer.addEventListener("click", (ev) => {
    const j = ev.target.closest("[data-jump]");
    if (j) { const h = body.querySelector("#" + j.dataset.jump); closeDrawer();
      scrollTo(h ? window.scrollY + h.getBoundingClientRect().top - 12 : window.scrollY); return; }
    const bj = ev.target.closest("[data-bjump]");
    if (bj) { const b = loadBm()[Number(bj.dataset.bjump)]; closeDrawer();
      if (b) window.scrollTo({ top: body.offsetTop + b.frac * readSpan(), behavior: "smooth" }); return; }
    const bd = ev.target.closest("[data-bdel]");
    if (bd) { const bms = loadBm(); bms.splice(Number(bd.dataset.bdel), 1);
      localStorage.setItem(bmKey, JSON.stringify(bms)); renderDrawer("bookmarks"); return; }
    if (ev.target.closest("[data-badd]")) { addBookmarkHere(); renderDrawer("bookmarks"); return; }
    if (ev.target.dataset.act === "size-up") { const p = loadPrefs(); p.fontSize = Math.min(28, (p.fontSize ?? 18) + 1); savePrefs(p); openReader(el, receipt, plaintext); return; }
    if (ev.target.dataset.act === "size-down") { const p = loadPrefs(); p.fontSize = Math.max(14, (p.fontSize ?? 18) - 1); savePrefs(p); openReader(el, receipt, plaintext); return; }
    if (ev.target.dataset.lh) { const p = loadPrefs(); p.lineHeight = Number(ev.target.dataset.lh); savePrefs(p); openReader(el, receipt, plaintext); return; }
    if (ev.target.dataset.w) { const p = loadPrefs(); p.widthRem = Number(ev.target.dataset.w); savePrefs(p); openReader(el, receipt, plaintext); return; }
    if (ev.target.dataset.serif !== undefined) { const p = loadPrefs(); p.serif = ev.target.dataset.serif === "1"; savePrefs(p); openReader(el, receipt, plaintext); return; }
    if (ev.target.dataset.theme) { const p = loadPrefs(); p.theme = ev.target.dataset.theme; savePrefs(p); openReader(el, receipt, plaintext); return; }
  });

  // ---- bookmark the current spot (star button re-used: drawer toggle + long? no — dedicated quick action) ----
  const addBookmarkHere = () => {
    const frac = readFrac();
    // Snippet: nearest paragraph text at viewport top
    const paras = [...body.children];
    let snip = receipt.title ?? "";
    const viewBottom = window.scrollY + window.innerHeight * 0.35;
    for (const p of paras) { if (p.offsetTop + body.offsetTop + p.offsetHeight > viewBottom) { snip = p.textContent.trim().slice(0, 80); break; } }
    const bms = loadBm();
    if (bms.some((b) => Math.abs(b.frac - frac) < 0.002)) return; // already marked
    bms.push({ frac, snippet: snip, at: new Date().toISOString() });
    localStorage.setItem(bmKey, JSON.stringify(bms));
    renderDrawer("bookmarks");
  };

  // ---- keyboard paging (ereader muscle memory) ----
  body.tabIndex = 0;
  body.addEventListener("keydown", (ev) => {
    if (["ArrowDown", "PageDown", " ", "j"].includes(ev.key)) { ev.preventDefault(); pageBy(1); }
    if (["ArrowUp", "PageUp", "k"].includes(ev.key)) { ev.preventDefault(); pageBy(-1); }
    if (ev.key === "Escape") closeDrawer();
  });
  // Bookmark shortcut: "b".
  body.addEventListener("keydown", (ev) => {
    if (ev.key === "b" && !ev.metaKey && !ev.ctrlKey) addBookmarkHere();
  });

  // ---- tap zones: left/right edges page, center shows bookmarks drawer star? ----
  // Left/right 18% edges = page turn; tap-to-bookmark is the star button.
  body.addEventListener("click", (ev) => {
    if (ev.target.closest("a, button, img, blockquote, code")) return; // don't page on interactive taps
    const r = body.getBoundingClientRect();
    const x = ev.clientX - r.left;
    if (x < r.width * 0.15) pageBy(-1);
    else if (x > r.width * 0.85) pageBy(1);
  });

  // toolbar double-duty: star in the title adds a bookmark at current spot
  const starBtn = el.querySelector('[data-drawer="bookmarks"]');
  starBtn.title = "Bookmarks";

  // restore position (fraction-anchored) then paint progress
  if (posFrac !== null) {
    window.scrollTo({ top: body.offsetTop + posFrac * readSpan() });
  }
  syncProgress();
  body.focus({ preventScroll: true });

  // expose a quick-add for the toolbar via context: none needed.
  window.__readerAddBookmark = addBookmarkHere;
}

// Reader rendering: safe markdown subset. Everything is HTML-escaped FIRST,
// then formatting is applied to the escaped string — no raw HTML ever runs
// from text content. Supports: # headings (h1-h3), **bold**, *italic*,
// > blockquotes, -/* unordered lists, 1. ordered lists, --- hr, blank-line
// paragraphs. Obsidian [[wikilinks]] render as their inner text.

function mdInline(s) {
  // s is already HTML-escaped. Apply inline formatting.
  return s
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[\[([^\]]+)\]\]/g, "$1") // wikilink -> plain text
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "<a href=\"$2\" target=\"_blank\" rel=\"noopener\">$1</a>");
}

export function readerParagraphs(text) {
  const norm = text.replace(/\r\n/g, "\n");
  const blocks = norm.split(/\n\s*\n/);
  const out = [];
  let listBuf = [];
  const flushList = () => {
    if (!listBuf.length) return;
    const ordered = /^\s*\d+\./.test(listBuf[0]);
    const items = listBuf.map((l) =>
      `<li>${mdInline(escBlocks(l.replace(/^\s*(?:[-*]|\d+\.)\s+/, "")))}</li>`).join("");
    out.push(`<${ordered ? "ol" : "ul"}>${items}</${ordered ? "ol" : "ul"}>`);
    listBuf = [];
  };
  // escape happens INSIDE mdInline inputs — structure is detected on raw text
  const escBlocks = (t) => t.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
  for (const raw of blocks) {
    const b = raw.trim();
    if (!b) continue;
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(b)) { flushList(); out.push("<hr>"); continue; }
    const heading = b.match(/^(#{1,3})\s+([\s\S]+)$/);
    if (heading && !b.includes("\n")) {
      flushList();
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${mdInline(escBlocks(heading[2]))}</h${lvl}>`);
      continue;
    }
    const lines = b.split("\n");
    if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l)) && lines.length) {
      listBuf.push(...lines); continue;
    }
    flushList();
    const bq = lines.every((l) => /^>\s?/.test(l));
    if (bq) {
      out.push(`<blockquote>${mdInline(escBlocks(lines.map((l) => l.replace(/^>\s?/, "")).join(" ")))}</blockquote>`);
      continue;
    }
    // multi-line paragraph: join soft wraps
    out.push(`<p>${mdInline(escBlocks(lines.join(" ")))}</p>`);
  }
  flushList();
  return out.join("\n");
}

function throttle(fn, ms) {
  let last = 0, timer = null;
  return (...args) => {
    const now = Date.now();
    if (now - last >= ms) { last = now; fn(...args); }
    else { clearTimeout(timer); timer = setTimeout(() => { last = Date.now(); fn(...args); }, ms - (now - last)); }
  };
}

/* ============================== AUDIO ============================== */

// Sniff the real container format from magic bytes instead of trusting the
// publish-time mediaType. Browsers are picky about wrong MIME labels.
function sniffMime(bytes, fallbackKind) {
  const u8 = new Uint8Array(bytes.buffer ?? bytes);
  const str = (n, off) => String.fromCharCode(...u8.slice(off, off + n));
  if (str(3, 0) === "ID3" || (u8[0] === 0xFF && (u8[1] & 0xE0) === 0xE0)) return "audio/mpeg";
  if (str(4, 0) === "fTyp" || str(4, 4) === "ftyp") return "video/mp4";
  if (str(4, 0) === "OggS") return "audio/ogg";
  if (str(4, 0) === "RIFF" && str(4, 8) === "WAVE") return "audio/wav";
  if (u8[0] === 0x66 && u8[1] === 0x4C && u8[2] === 0x61) return "audio/flac";
  if (str(4, 0) === "%PDF") return "application/pdf";
  return fallbackKind === "video" ? "video/mp4" : "audio/mpeg";
}

// ------------------------- GLOBAL AUDIO DOCK -------------------------
// One <audio> element, owned by the app shell, living OUTSIDE the SPA views:
// playback survives navigation (browse the store while your album plays).
// The decrypted bytes stay sealed in the blob URL — no view, no network,
// just the element. Dock teardown = revoke URL + drop element.
const VOL_KEY = "frehold.player.vol";
const MPOS_KEY = (tid) => "frehold.player.pos." + tid;

let dock = null; // { audio, url, titleId, receipt, trackIdx, els }

function fmtTime(sec) {
  if (!isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60), ss = Math.floor(sec % 60);
  return m + ":" + String(ss).padStart(2, "0");
}

function getDockDom() {
  let root = document.getElementById("audio-dock");
  if (root) return root;
  root = document.createElement("div");
  root.id = "audio-dock";
  root.hidden = true;
  root.innerHTML = `
    <div class="dock-row">
      <div class="dock-art" id="dock-art">♪</div>
      <div class="dock-meta">
        <div class="dock-title" id="dock-title">—</div>
        <div class="dock-sub" id="dock-sub"></div>
      </div>
      <button class="ghost tbtn dock-ctl" data-dact="prev" title="Previous track">⏮</button>
      <button class="primary tbtn dock-ctl" data-dact="play" title="Play / pause">▶</button>
      <button class="ghost tbtn dock-ctl" data-dact="next" title="Next track">⏭</button>
      <button class="ghost tbtn dock-ctl" data-dact="close" title="Stop and close the player">✕</button>
    </div>
    <div class="dock-seek">
      <span class="ttime" id="dock-cur">0:00</span>
      <input type="range" id="dock-seek" min="0" max="100" value="0" step="0.1">
      <span class="ttime" id="dock-dur">0:00</span>
    </div>`;
  document.body.appendChild(root);
  return root;
}

function dockClose() {
  if (!dock) return;
  try { localStorage.removeItem(MPOS_KEY(dock.titleId)); } catch {}
  dock.audio.pause();
  dock.audio.src = "";
  URL.revokeObjectURL(dock.url);
  const root = getDockDom();
  root.hidden = true;
  dock = null;
}

export async function openMediaPlayer(el, receipt, plaintext) {
  const kind = receipt.mediaType ?? "music";
  const mime = sniffMime(plaintext, kind);
  const url = URL.createObjectURL(new Blob([plaintext], { type: mime }));
  const tracks = receipt.tracks ?? [];
  const title = receipt.title ?? "Untitled";
  const titleId = receipt.titleId ?? title;

  // ---- VIDEO: in-place player with resume ----
  if (kind === "video") {
    el.innerHTML = `
      <div class="readerwrap">
        <div class="readertop"><h1 style="margin:0">${esc(title)}</h1>
          <button class="ghost" onclick="window.renderLibraryAsync()">Library</button></div>
        <div class="player">
          <video controls playsinline preload="metadata" src="${url}"
            style="width:100%;aspect-ratio:16/9;border-radius:8px;background:#000"></video>
          <p class="hint" style="margin-top:.6rem" id="v-resume-note">Playing your permanent copy. This works offline,
          and nobody can switch it off.</p>
        </div>
      </div>`;
    const vid = el.querySelector("video");
    let restored = false;
    const savedPos = Number(localStorage.getItem(MPOS_KEY(titleId)) ?? 0);
    vid.addEventListener("loadedmetadata", () => {
      if (savedPos > 5 && savedPos < vid.duration - 10) {
        vid.currentTime = savedPos;
        restored = true;
        const note = el.querySelector("#v-resume-note");
        if (note) note.textContent = "Resumed at " + fmtTime(savedPos) + ", your copy, permanent and offline-playable.";
      }
    });
    const save = () => {
      try {
        if (vid.currentTime > 0 && !vid.ended)
          localStorage.setItem(MPOS_KEY(titleId), String(Math.floor(vid.currentTime)));
        else localStorage.removeItem(MPOS_KEY(titleId));
      } catch {}
    };
    vid.addEventListener("pause", save);
    vid.addEventListener("ended", save);
    // Self-cleaning autosave: stops itself once the video element is torn
    // down by a view re-render (no orphaned timers holding dead elements).
    const autosave = setInterval(() => {
      if (!vid.isConnected) { clearInterval(autosave); return; }
      save();
    }, 5000);
    vid.play?.().catch(() => {}); // gesture permitting
    return;
  }

  // ---- AUDIO: render the view, then hand playback to the dock ----
  el.innerHTML = `
    <div class="readerwrap">
      <div class="readertop"><h1 style="margin:0">${esc(title)}</h1>
        <button class="ghost" onclick="window.renderLibraryAsync()">Library</button></div>
      <div class="player">
        <div class="player-head">
          <div class="player-art serif">${esc(title.charAt(0))}</div>
          <div class="player-meta">
            <div class="player-title">${esc(title)}</div>
            <div class="hint">${tracks.length ? tracks.length + " tracks" : "Your copy, permanent and offline-playable"}</div>
          </div>
        </div>
        <p class="hint" style="margin:.6rem 0 .2rem">Playback keeps going while you browse, controls live in the mini-player.</p>
        ${tracks.length ? `<div class="tracklist player-tracks" id="playlist">${tracks.map((tr, i) =>
          `<div class="trow" data-i="${i}" data-name="${esc(tr.name)}"><span class="tnum">${i + 1}</span>
           <span class="tname">${esc(tr.name)}</span></div>`).join("")}</div>
          <p class="hint" style="font-size:.72rem;margin-top:.4rem">Single-file album: track positions are estimated from length.</p>` : ""}
      </div>
    </div>`;

  // Fresh dock session for this title (revokes any previous blob).
  if (dock) dockClose();
  const root = getDockDom();
  const audio = new Audio(url);
  audio.preload = "metadata";
  const savedVol = Number(localStorage.getItem(VOL_KEY) ?? 80);
  audio.volume = savedVol / 100;
  dock = { audio, url, titleId, receipt, trackIdx: -1 };

  // Dock DOM fill
  root.querySelector("#dock-title").textContent = title;
  root.querySelector("#dock-art").textContent = title.charAt(0);
  const sub = root.querySelector("#dock-sub");
  sub.textContent = tracks.length ? tracks[0].name : "";
  root.hidden = false;

  const playBtn = root.querySelector('[data-dact="play"]');
  const seekEl = root.querySelector("#dock-seek");
  const curEl = root.querySelector("#dock-cur");
  const durEl = root.querySelector("#dock-dur");

  const setPlayIcon = () => (playBtn.textContent = audio.paused ? "▶" : "⏸");
  audio.addEventListener("play", setPlayIcon);
  audio.addEventListener("pause", setPlayIcon);

  audio.addEventListener("loadedmetadata", () => (durEl.textContent = fmtTime(audio.duration)));

  // Resume position
  const savedPos = Number(localStorage.getItem(MPOS_KEY(titleId)) ?? 0);
  let resumedNote = false;
  audio.addEventListener("loadedmetadata", () => {
    if (savedPos > 5 && savedPos < audio.duration - 5) {
      audio.currentTime = savedPos;
      resumedNote = true;
      sub.textContent = "Resumed at " + fmtTime(savedPos);
      setTimeout(() => { if (dock && dock.audio === audio) sub.textContent = tracks[dock.trackIdx]?.name ?? ""; }, 3500);
    }
  });

  let lastSave = 0;
  audio.addEventListener("timeupdate", () => {
    if (!dock || dock.audio !== audio) return;
    curEl.textContent = fmtTime(audio.currentTime);
    seekEl.value = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
    // highlight current estimated track in the in-page list (if still mounted)
    const rows = document.querySelectorAll("#playlist .trow");
    if (rows.length && audio.duration) {
      const i = Math.min(rows.length - 1, Math.floor((audio.currentTime / audio.duration) * rows.length));
      if (i !== dock.trackIdx) {
        dock.trackIdx = i;
        rows.forEach((r, k) => r.classList.toggle("playing", k === i));
        const nm = rows[i]?.dataset.name;
        if (nm && !resumedNote) sub.textContent = "Playing: " + nm;
      }
    }
    const now = Date.now();
    if (now - lastSave > 5000) {
      lastSave = now;
      try { if (!audio.paused) localStorage.setItem(MPOS_KEY(titleId), String(Math.floor(audio.currentTime))); } catch {}
    }
  });
  audio.addEventListener("ended", () => { try { localStorage.removeItem(MPOS_KEY(titleId)); } catch {} });

  seekEl.oninput = () => {
    if (dock && dock.audio === audio && audio.duration)
      audio.currentTime = (Number(seekEl.value) / 100) * audio.duration;
  };

  // Track navigation (duration-weighted estimate, same honesty as before)
  function jumpTo(i) {
    if (!dock || dock.audio !== audio || !audio.duration) return;
    const rows = document.querySelectorAll("#playlist .trow");
    if (!rows.length) return;
    dock.trackIdx = ((i % rows.length) + rows.length) % rows.length;
    rows.forEach((r, k) => r.classList.toggle("playing", k === dock.trackIdx));
    const frac = dock.trackIdx / rows.length;
    audio.currentTime = frac * audio.duration;
    sub.textContent = "Playing: " + (rows[dock.trackIdx]?.dataset.name ?? "");
    audio.play().catch(() => {});
  }
  root.querySelector('[data-dact="prev"]').onclick = () => jumpTo((dock?.trackIdx ?? 0) <= 0 ? 0 : dock.trackIdx - 1);
  root.querySelector('[data-dact="next"]').onclick = () => jumpTo((dock?.trackIdx ?? -1) + 1);
  el.querySelectorAll("#playlist .trow").forEach((r) => (r.onclick = () => jumpTo(Number(r.dataset.i))));
  root.querySelector('[data-dact="close"]').onclick = dockClose;
  playBtn.onclick = () => (audio.paused ? audio.play() : audio.pause());

  audio.play().catch(() => {}); // blocked autoplay just shows ▶
}

