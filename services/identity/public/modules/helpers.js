// Shared small utilities: toast, cover gradients, b64, escapeHtml, api().
// api(): prefix relative API paths with the backend origin. Empty prefix when
// the identity service serves the site itself (Fly/localhost); absolute URL
// when the frontend is hosted elsewhere (Arweave/ArNS) and calls cross-origin.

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
  // Audit 2026-12-09 (tightening): quotes now escaped too — titles land in
  // alt="..." / title="..." attributes, and a crafted title with a quote
  // could break out of the attribute context.
  return String(t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;").replace(/'/g,"&#39;");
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
// Feedback dialog: bug report / feature request. Sent to /api/feedback
// with optional wallet attribution (only if signed in).
export async function feedbackDialog(state) {
  const res = await themedForm({
    heading: "Report a bug or suggest a feature",
    doctrine: "Beta feedback goes straight to the team. If you're signed in, we'll know it's you (so we can follow up) — nothing else is collected.",
    submitLabel: "Send",
    fields: [
      { name: "kind", label: "Type", type: "text", value: "bug",
        hint: "'bug' for something broken, 'feature' for a wish" },
      { name: "text", label: "Details", type: "textarea", value: "",
        hint: "What happened, or what you'd love to see. 5-2000 characters." },
    ],
  });
  if (!res) return;
  if (!["bug", "feature"].includes(res.kind)) { msg("Type must be 'bug' or 'feature'."); return; }
  try {
    const r = await fetch(api("/api/feedback"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: res.kind, text: res.text,
        from: state?.walletAddr ?? null }),
    });
    const j = await r.json();
    if (j.ok) msg("Thank you! Report " + j.id + " received.");
    else msg("Could not send: " + (j.error ?? r.status));
  } catch (e) { msg("Could not send: " + (e.message ?? e)); }
}

// Multi-field themed dialog: optional cover preview/editor on the left,
// labelled fields on the right. Returns { fieldName: value, coverDataUrl? }
// or null if cancelled. Used by the unified work editor (editUI).
export function themedForm(cfg) {
  document.getElementById("tf-modal")?.remove();
  const bg = document.createElement("div");
  bg.id = "tf-modal";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.45);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem";
  const esc = (v) => String(v ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/"/g,"&quot;");
  const fieldHtml = (f) => `
    <div style="margin-bottom:.9rem">
      <label style="display:block;font-size:.78rem;color:var(--soft);margin-bottom:.25rem">${esc(f.label)}</label>
      ${f.type === "textarea"
        ? `<textarea name="${f.name}" rows="4" style="width:100%;font:inherit;padding:.6rem .7rem;border:1px solid var(--border);border-radius:8px;background:var(--paper);color:var(--ink);outline:none;resize:vertical">${esc(f.value)}</textarea>`
        : `<input name="${f.name}" type="${f.type ?? "text"}" value="${esc(f.value)}"
             style="width:100%;font:inherit;padding:.6rem .7rem;border:1px solid var(--border);border-radius:8px;background:var(--paper);color:var(--ink);outline:none">`}
      ${f.hint ? `<div style="font-size:.72rem;color:var(--soft);margin-top:.2rem">${esc(f.hint)}</div>` : ""}
    </div>`;
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1.3rem 1.4rem;width:min(46rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.25)">
      <div style="font-weight:600;font-size:1.05rem;margin-bottom:.2rem">${esc(cfg.heading)}</div>
      ${cfg.doctrine ? `<p style="color:var(--soft);font-size:.82rem;margin:0 0 1rem">${esc(cfg.doctrine)}</p>` : ""}
      <div style="display:flex;gap:1.2rem;flex-wrap:wrap">
        <div style="flex:0 0 10rem;text-align:center">
          <img id="tf-cover" src="${cfg.coverPreviewUrl ?? ""}" alt=""
            style="width:10rem;height:15rem;object-fit:cover;border-radius:10px;border:1px solid var(--border);background:var(--paper);cursor:pointer;${cfg.coverPreviewUrl ? "" : "display:none"}"
            title="Click to change the cover">
          <div id="tf-cover-box" style="width:10rem;height:15rem;border:2px dashed var(--border);border-radius:10px;display:flex;align-items:center;justify-content:center;color:var(--soft);font-size:.8rem;cursor:pointer;${cfg.coverPreviewUrl ? "display:none" : ""}">
            Click to pick a cover<br>(optional)
          </div>
          <div style="font-size:.72rem;color:var(--soft);margin-top:.3rem">png/jpeg/webp/gif/avif, max 2MB</div>
          <input id="tf-cover-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" style="display:none">
        </div>
        <div style="flex:1 1 16rem;min-width:16rem">
          ${(cfg.fields ?? []).map(fieldHtml).join("")}
        </div>
      </div>
      <div style="display:flex;gap:.6rem;justify-content:flex-end;margin-top:.4rem">
        <button id="tf-cancel" class="ghost" style="font:inherit">Cancel</button>
        <button id="tf-ok" style="font:inherit;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:8px;padding:.45rem 1.1rem;cursor:pointer;font-weight:600">${esc(cfg.submitLabel ?? "Save")}</button>
      </div>
    </div>`;
  document.body.appendChild(bg);
  const img = bg.querySelector("#tf-cover");
  const box = bg.querySelector("#tf-cover-box");
  const fileInput = bg.querySelector("#tf-cover-input");
  let coverDataUrl = null;
  const pick = () => fileInput.click();
  img.onclick = pick; box.onclick = pick;
  fileInput.onchange = () => {
    const f = fileInput.files?.[0];
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) { alert("Cover too large (max 2MB)."); return; }
    const fr = new FileReader();
    fr.onload = () => {
      coverDataUrl = fr.result;
      img.src = coverDataUrl;
      img.style.display = ""; box.style.display = "none";
    };
    fr.readAsDataURL(f);
  };
  const first = bg.querySelector("input:not(#tf-cover-input),textarea");
  if (first) { first.focus(); }
  return new Promise((resolve) => {
    const done = (v) => { bg.remove(); resolve(v); };
    bg.querySelector("#tf-ok").onclick = () => {
      const out = {};
      for (const f of cfg.fields ?? []) {
        const el = bg.querySelector(`[name="${f.name}"]`);
        out[f.name] = el ? el.value : undefined;
      }
      if (coverDataUrl) out.coverDataUrl = coverDataUrl;
      done(out);
    };
    bg.querySelector("#tf-cancel").onclick = () => done(null);
    bg.onclick = (e) => { if (e.target === bg) done(null); };
    bg.addEventListener("keydown", (e) => {
      if (e.key === "Escape") done(null);
      if (e.key === "Enter" && e.target.tagName !== "TEXTAREA") bg.querySelector("#tf-ok").click();
    });
  });
}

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


// Large centered checkout status panel: the user needs to know exactly
// what their wallet is asking of them ("sign the message", "approve $X").
// Shows throughout checkout; replaces the tiny bottom toast for money flows.
export function checkoutStatus(html, { spin = true } = {}) {
  document.getElementById("checkout-panel")?.remove();
  const bg = document.createElement("div");
  bg.id = "checkout-panel";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.55);display:flex;align-items:center;justify-content:center;z-index:9998;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:2rem 2.2rem;width:min(30rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.3);text-align:center">
      ${spin ? `<div style="margin:0 auto .9rem;width:34px;height:34px;border:3px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:frehold-spin 1s linear infinite"></div>` : ""}
      <div style="font-weight:600;font-size:1.05rem;line-height:1.5;margin-bottom:.5rem">${html}</div>
    </div>`;
  // spin keyframes (add once)
  if (!document.getElementById("frehold-spin-style")) {
    const st = document.createElement("style");
    st.id = "frehold-spin-style";
    st.textContent = "@keyframes frehold-spin { to { transform: rotate(360deg); } }";
    document.head.appendChild(st);
  }
  document.body.appendChild(bg);
}
export function checkoutStatusClose() {
  document.getElementById("checkout-panel")?.remove();
}

// Centered confirmation dialog (money actions: give them room to breathe).
export function themedConfirm(titleText, opts = {}) {
  document.getElementById("tc-modal")?.remove();
  const bg = document.createElement("div");
  bg.id = "tc-modal";
  bg.style.cssText = "position:fixed;inset:0;background:rgba(10,8,18,.5);display:flex;align-items:center;justify-content:center;z-index:9999;padding:1rem";
  bg.innerHTML = `
    <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:1.8rem 1.9rem;width:min(30rem,94vw);box-shadow:0 12px 40px rgba(0,0,0,.3);text-align:center">
      <div style="font-weight:600;font-size:1.15rem;margin-bottom:.6rem">${titleText}</div>
      <p style="color:var(--soft);font-size:.9rem;line-height:1.55;margin:0 0 1.4rem">${opts.body ?? ""}</p>
      <div style="display:flex;gap:.8rem;justify-content:center">
        <button id="tc-cancel" class="ghost" style="font:inherit;padding:.55rem 1.3rem">${opts.cancelText ?? "Cancel"}</button>
        <button id="tc-ok" style="font:inherit;background:var(--accent);color:var(--paper);border:1px solid var(--accent);border-radius:8px;padding:.55rem 1.5rem;cursor:pointer;font-weight:600">${opts.okText ?? "Confirm"}</button>
      </div>
    </div>`;
  document.body.appendChild(bg);
  const okBtn = bg.querySelector("#tc-ok");
  okBtn.focus();
  return new Promise((resolve) => {
    const done = (v) => { bg.remove(); resolve(v); };
    okBtn.onclick = () => done(true);
    bg.querySelector("#tc-cancel").onclick = () => done(false);
    bg.onclick = (e) => { if (e.target === bg) done(false); };
    bg.onkeydown = (e) => {
      if (e.key === "Enter") done(true);
      if (e.key === "Escape") done(false);
    };
  });
}

// ---------- CART (local-only, anonymous, one copy per work) ----------
export function getCart() {
  try { return JSON.parse(localStorage.getItem("frehold.cart") ?? "[]"); }
  catch { return []; }
}
export function inCart(id) { return getCart().includes(id); }
export function addToCart(id) {
  if (inCart(id)) return false;
  const c = getCart(); c.push(id);
  localStorage.setItem("frehold.cart", JSON.stringify(c));
  renderCartBadge(); return true;
}
export function removeFromCart(id) {
  const c = getCart().filter((x) => x !== id);
  localStorage.setItem("frehold.cart", JSON.stringify(c));
  renderCartBadge();
}
export function clearCart() {
  localStorage.setItem("frehold.cart", "[]");
  renderCartBadge();
}
export function renderCartBadge() {
  const el = document.getElementById("cart-badge");
  if (!el) return;
  const n = getCart().length;
  el.textContent = n ? String(n) : "";
  el.style.display = n ? "" : "none";
}

// ---- EU digital-content consent (Consumer Rights Directive exception) ----
// The 14-day EU withdrawal right doesn't apply only if the buyer EXPRESSLY
// consented, BEFORE the sale, to instant supply. So: unchecked box blocks
// payment; ticking it records consent + evidence text on the payment intent.
export const EU_CONSENT_TEXT =
  "Start my download immediately — I understand I'll get instant permanent " +
  "access and waive my 14-day EU right of withdrawal for this purchase.";
export const EU_CONSENT_VERSION = "eu-consent-v1-2026-12-09";
let euConsentedThisSession = false;

export function euSessionConsent() { return euConsentedThisSession; }

// Renders into `container` a labelled checkbox. Returns { wrapper, checkbox }.
export function euConsentCheckbox(container) {
  const wrap = document.createElement("label");
  wrap.style.cssText = "display:flex;gap:.7rem;align-items:flex-start;text-align:left;" +
    "background:var(--surface-2,var(--paper));border:1px solid var(--border);" +
    "border-radius:10px;padding:.8rem .9rem;cursor:pointer;font-size:.82rem;line-height:1.5";
  wrap.innerHTML =
    `<input type="checkbox" id="eu-consent-box" style="margin-top:.15rem;accent-color:var(--accent);width:1.05rem;height:1.05rem;flex:none">
     <span>${EU_CONSENT_TEXT} <a href="/terms.html" target="_blank" rel="noopener" style="color:var(--accent)">Details</a></span>`;
  container.appendChild(wrap);
  const box = wrap.querySelector("#eu-consent-box");
  if (euConsentedThisSession) box.checked = true;
  box.addEventListener("change", () => { euConsentedThisSession = box.checked; });
  return { wrapper: wrap, checkbox: box };
}
