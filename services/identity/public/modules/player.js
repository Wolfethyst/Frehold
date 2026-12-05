// Full media experience: reader with typography + progress, audio player with
// transport controls + playlist, video player. Ownership framing stays quiet:
// the platform's job ends at handing you the bytes.

import { escapeHtml, coverStyle } from "./helpers.js";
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

export async function openMediaPlayer(el, receipt, plaintext) {
  const kind = receipt.mediaType ?? "music";
  const mime = sniffMime(plaintext, kind);
  const url = URL.createObjectURL(new Blob([plaintext], { type: mime }));
  const tracks = receipt.tracks ?? [];

  if (kind === "video") {
    el.innerHTML = `
      <div class="readerwrap">
        <div class="readertop"><h1 style="margin:0">${esc(receipt.title ?? "Untitled")}</h1>
          <button class="ghost" onclick="window.renderLibraryAsync()">Library</button></div>
        <div class="player">
          <video controls autoplay src="${url}" style="width:100%;border-radius:8px;background:#000"></video>
          <p class="hint" style="margin-top:.6rem">Playing your permanent copy. This works offline,
          and nobody can switch it off.</p>
        </div>
      </div>`;
    return;
  }

  el.innerHTML = `
    <div class="readerwrap">
      <div class="readertop"><h1 style="margin:0">${esc(receipt.title ?? "Untitled")}</h1>
        <button class="ghost" onclick="window.renderLibraryAsync()">Library</button></div>
      <div class="player">
        <div class="player-head">
          <div class="player-art serif">${esc((receipt.title ?? "?").charAt(0))}</div>
          <div class="player-meta">
            <div class="player-title">${esc(receipt.title ?? "Untitled")}</div>
            <div class="hint">${tracks.length ? tracks.length + " tracks" : "Your copy, permanent and offline-playable"}</div>
          </div>
        </div>
        ${tracks.length ? `<div class="tracklist player-tracks" id="playlist">${tracks.map((tr, i) =>
          `<div class="trow" data-i="${i}" data-name="${esc(tr.name)}"><span class="tnum">${i + 1}</span>
           <span class="tname">${esc(tr.name)}</span><span class="tdur" id="td-${i}"></span></div>`).join("")}</div>` : ""}
        <div class="transport">
          <audio id="audio-el" preload="metadata" src="${url}"></audio>
          <button class="ghost tbtn" data-act="prev" title="Previous">⏮</button>
          <button class="primary tbtn tbig" data-act="play" title="Play / pause">▶</button>
          <button class="ghost tbtn" data-act="next" title="Next">⏭</button>
          <span class="ttime" id="t-cur">0:00</span>
          <input type="range" id="t-seek" min="0" max="100" value="0" step="0.1">
          <span class="ttime" id="t-dur">0:00</span>
          <button class="ghost tbtn" data-act="mute" title="Mute">♪</button>
          <input type="range" id="t-vol" min="0" max="100" value="80">
        </div>
        <p class="hint" style="margin-top:.6rem">Playing your permanent copy. This works offline,
        and nobody can switch it off.</p>
      </div>
    </div>`;

  const audio = el.querySelector("#audio-el");
  const playBtn = el.querySelector('[data-act="play"]');
  const seek = el.querySelector("#t-seek");
  const cur = el.querySelector("#t-cur");
  const dur = el.querySelector("#t-dur");
  const vol = el.querySelector("#t-vol");
  const rows = [...el.querySelectorAll("#playlist .trow")];
  let trackIdx = -1;

  const fmt = (s) => {
    if (!isFinite(s)) return "0:00";
    const m = Math.floor(s / 60), ss = Math.floor(s % 60);
    return m + ":" + String(ss).padStart(2, "0");
  };

  audio.addEventListener("loadedmetadata", () => (dur.textContent = fmt(audio.duration)));
  audio.addEventListener("timeupdate", () => {
    cur.textContent = fmt(audio.currentTime);
    seek.value = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
  });
  seek.oninput = () => {
    if (audio.duration) audio.currentTime = (Number(seek.value) / 100) * audio.duration;
  };
  vol.oninput = () => (audio.volume = Number(vol.value) / 100);

  const setPlayIcon = () => (playBtn.textContent = audio.paused ? "▶" : "⏸");
  audio.addEventListener("play", setPlayIcon);
  audio.addEventListener("pause", setPlayIcon);

  playBtn.onclick = () => (audio.paused ? audio.play() : audio.pause());

  // Track jumping: estimates positions proportionally by track order.
  // (True per-track cue points need per-file albums; duration-weighted seeking
  // is the honest v2 approximation until then.)
  function jumpTo(i) {
    if (!rows.length || !audio.duration) return;
    trackIdx = ((i % rows.length) + rows.length) % rows.length;
    rows.forEach((r, k) => r.classList.toggle("playing", k === trackIdx));
    const frac = trackIdx / rows.length;
    audio.currentTime = frac * audio.duration;
    audio.play();
  }
  el.querySelector('[data-act="prev"]').onclick = () => jumpTo(trackIdx === -1 ? 0 : trackIdx - 1);
  el.querySelector('[data-act="next"]').onclick = () => jumpTo(trackIdx === -1 ? 0 : trackIdx + 1);
  rows.forEach((r) => (r.onclick = () => jumpTo(Number(r.dataset.i))));
  // highlight current track while playing
  audio.addEventListener("timeupdate", () => {
    if (!rows.length || !audio.duration) return;
    const i = Math.min(rows.length - 1, Math.floor((audio.currentTime / audio.duration) * rows.length));
    if (i !== trackIdx) {
      trackIdx = i;
      rows.forEach((r, k) => r.classList.toggle("playing", k === i));
    }
    const name = rows[trackIdx]?.dataset.name;
    if (name) el.querySelector(".player-meta .hint").textContent = "Playing: " + name;
  });

  el.querySelector('[data-act="mute"]').onclick = (e) => {
    audio.muted = !audio.muted;
    e.target.style.opacity = audio.muted ? ".4" : "1";
  };
}
