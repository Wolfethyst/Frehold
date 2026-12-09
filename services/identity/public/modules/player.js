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
  const fontSize = prefs.fontSize ?? 18;
  const lineHeight = prefs.lineHeight ?? 1.7;
  const theme = prefs.theme ?? "paper";
  const savedPos = Number(localStorage.getItem(POS_KEY(tid)) ?? 0);

  const themes = {
    paper: { bg: "#faf9f6", fg: "#16131c" },
    sepia: { bg: "#f4ecd8", fg: "#5b4636" },
    night: { bg: "#14121a", fg: "#d8d4e0" },
  };
  const t = themes[theme] ?? themes.paper;

  el.innerHTML = `
    <div class="reader-shell" style="background:${t.bg};color:${t.fg}">
      <div class="readertop">
        <h1 style="margin:0;color:${t.fg}">${esc(receipt.title ?? "Untitled")}</h1>
        <div class="reader-tools" style="color:${t.fg}">
          <button class="ghost rtool" data-act="size-down" title="Smaller text">A−</button>
          <button class="ghost rtool" data-act="size-up" title="Larger text">A+</button>
          <button class="ghost rtool" data-act="theme" title="Change theme">${theme === "night" ? "Day" : "Night"}</button>
          <button class="ghost" onclick="window.renderLibraryAsync()">Library</button>
        </div>
      </div>
      <div class="progress-rail"><div class="progress-fill" id="reader-progress"></div></div>
      <article class="reader-body" id="reader-body"
        style="font-size:${fontSize}px;line-height:${lineHeight};color:${t.fg}">${readerParagraphs(text)}</article>
    </div>`;

  const body = el.querySelector("#reader-body");
  if (savedPos > 0 && savedPos < body.scrollHeight - innerHeight)
    body.scrollTop = savedPos;

  const fill = el.querySelector("#reader-progress");
  const onScroll = () => {
    const max = body.scrollHeight - body.clientHeight;
    const pct = max > 0 ? Math.min(100, (body.scrollTop / max) * 100) : 0;
    fill.style.width = pct + "%";
    localStorage.setItem(POS_KEY(tid), String(Math.floor(body.scrollTop)));
  };
  body.addEventListener("scroll", throttle(onScroll, 150));

  el.querySelectorAll(".rtool").forEach((b) => (b.onclick = () => {
    const p = loadPrefs();
    const act = b.dataset.act;
    if (act === "size-up") p.fontSize = Math.min(28, (p.fontSize ?? 18) + 2);
    if (act === "size-down") p.fontSize = Math.max(14, (p.fontSize ?? 18) - 2);
    if (act === "theme") p.theme = (p.theme === "night" ? "paper" : p.theme === "paper" ? "sepia" : "night");
    savePrefs(p);
    openReader(el, receipt, plaintext); // re-render with new prefs
  }));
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
        if (note) note.textContent = "Resumed at " + fmtTime(savedPos) + " — your copy, permanent and offline-playable.";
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
        <p class="hint" style="margin:.6rem 0 .2rem">Playback keeps going while you browse — controls live in the mini-player.</p>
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
  sub.textContent = tracks.length ? tracks[0].name : "—";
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
      setTimeout(() => { if (dock && dock.audio === audio) sub.textContent = tracks[dock.trackIdx]?.name ?? "—"; }, 3500);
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
    sub.textContent = "Playing: " + (rows[dock.trackIdx]?.dataset.name ?? "—");
    audio.play().catch(() => {});
  }
  root.querySelector('[data-dact="prev"]').onclick = () => jumpTo((dock?.trackIdx ?? 0) <= 0 ? 0 : dock.trackIdx - 1);
  root.querySelector('[data-dact="next"]').onclick = () => jumpTo((dock?.trackIdx ?? -1) + 1);
  el.querySelectorAll("#playlist .trow").forEach((r) => (r.onclick = () => jumpTo(Number(r.dataset.i))));
  root.querySelector('[data-dact="close"]').onclick = dockClose;
  playBtn.onclick = () => (audio.paused ? audio.play() : audio.pause());

  audio.play().catch(() => {}); // blocked autoplay just shows ▶
}

