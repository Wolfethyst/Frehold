// Shared small utilities: toast, cover gradients, b64, escapeHtml, api().
// api(): prefix relative API paths with the backend origin. Empty prefix when
// the identity service serves the site itself (Fly/localhost); absolute URL
// when the frontend is hosted elsewhere (Arweave/ArNS) and calls cross-origin.
export function api(path) {
  const base = (typeof window !== "undefined" && window.FREHOLD_API) || "";
  return base + path;
}

let toastTimer = null;
export function msg(m, sticky) {
  const t = document.getElementById("toast");
  t.textContent = m; t.classList.add("show");
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => t.classList.remove("show"), 5000);
}

// Deterministic pleasant cover gradient from a title string
export function coverStyle(title) {
  let h = 0; for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `background:linear-gradient(135deg,hsl(${h},62%,46%),hsl(${(h+48)%360},68%,32%))`;
}
export const initial = (t) => (t.trim()[0] || "?").toUpperCase();
export const b64e = (u8) => btoa(String.fromCharCode(...u8));
export const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export function escapeHtml(t) {
  return String(t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
}

// Lazy module loaders (bundled locally — no CDN, self-contained)
let V = null, X = null;
export async function verifier() {
  if (!V) V = await import("/frehold-verifier.js");
  return V;
}
export async function x25519() {
  if (!X) X = (await import("/noble-x25519.js")).x25519;
  return X;
}

// ---------- follows (server-synced; localStorage is the offline cache) ------
// Signed-in follows sync to the account address (same address on every
// device for invisible wallets). Signed-out remains device-local.
export function getFollows() {
  try { return JSON.parse(localStorage.getItem("frehold.follows") ?? "{}"); }
  catch { return {}; }
}
export function saveFollowsCache(map) { localStorage.setItem("frehold.follows", JSON.stringify(map)); }
export function isFollowing(creator) { return !!getFollows()[creator]; }
export function toggleFollow(creator, name) {
  const f = getFollows();
  if (f[creator]) { delete f[creator]; msg("Unfollowed."); }
  else { f[creator] = { name: name ?? null, ts: Date.now() }; msg("Following"); }
  localStorage.setItem("frehold.follows", JSON.stringify(f));
}

// ---- Themes & avatars -------------------------------------------------
export const THEMES = ["light", "dark", "sepia", "midnight"];
export function setTheme(t) {
  if (!THEMES.includes(t)) return;
  document.documentElement.setAttribute("data-theme", t);
  localStorage.setItem("frehold.theme", t);
}
export function getTheme() {
  return localStorage.getItem("frehold.theme") || "light";
}

// Avatars: deterministic generative art from an address/name seed —
// no uploads (they'd need moderation + storage); every identity gets a
// unique, reproducible glyph instead of a default letter.
export function avatarGradient(seedStr) {
  let h = 2166136261;
  for (const ch of (seedStr || "frehold")) {
    h ^= ch.codePointAt(0); h = Math.imul(h, 16777619);
  }
  const hue = h % 360;
  return `linear-gradient(135deg, hsl(${hue} 65% 52%), hsl(${(hue + 60) % 360} 60% 38%))`;
}

// ---- Themed input dialog (replaces native prompt) -------------------------
// Injects a modal once, reuses it. Theme-aware (CSS vars), Enter submits,
// Esc/backdrop cancels. Returns null on cancel (like prompt), else the value.
let _tpResolve = null;
export function themedPrompt(titleText, initialValue = "", opts = {}) {
  document.getElementById("tp-modal")?.remove();
  const bg = document.createElement("div");
  bg.id = "tp-modal";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.45);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1.3rem 1.4rem;width:min(26rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.25)">
      <div style="font-weight:600;margin-bottom:.2rem">${opts.label ?? ""}</div>
      <p style="color:var(--soft);font-size:.82rem;margin:0 0 .8rem">${opts.hint ?? ""}</p>
      <input id="tp-input" value="${(initialValue ?? "").toString().replace(/"/g, "&quot;")}"
        ${opts.type ? `type="${opts.type}"` : ""}
        style="width:100%;font:inherit;padding:.6rem .7rem;border:1px solid var(--border);border-radius:8px;background:var(--paper);color:var(--ink);outline:none;margin-bottom:1rem">
      <div style="display:flex;gap:.6rem;justify-content:flex-end">
        <button id="tp-cancel" class="ghost" style="font:inherit">Cancel</button>
        <button id="tp-ok" style="font:inherit;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:8px;padding:.45rem 1.1rem;cursor:pointer;font-weight:600">${opts.okText ?? "Confirm"}</button>
      </div>
    </div>`;
  document.body.appendChild(bg);
  const input = bg.querySelector("#tp-input");
  input.focus(); input.select();
  return new Promise((resolve) => {
    _tpResolve = resolve;
    const done = (v) => { bg.remove(); _tpResolve = null; resolve(v); };
    bg.querySelector("#tp-ok").onclick = () => done(input.value);
    bg.querySelector("#tp-cancel").onclick = () => done(null);
    bg.onclick = (e) => { if (e.target === bg) done(null); };
    input.onkeydown = (e) => {
      if (e.key === "Enter") done(input.value);
      if (e.key === "Escape") done(null);
    };
  });
}
