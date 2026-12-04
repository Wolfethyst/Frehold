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
