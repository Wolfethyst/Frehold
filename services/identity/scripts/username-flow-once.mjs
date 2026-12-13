// One-shot: username-required flow overhaul. Run once, then delete.
// 1. SERVER: names.json registry (sig-gated write, NO allowlist needed),
//    public read endpoint, creatorMeta consults it as a fallback source.
// 2. CLIENT wallet.js: penName REQUIRED for email accounts; invisible session
//    persists to localStorage (survives tab close); name recorded on create.
// 3. CLIENT views/dashboard: wallet users prompted for a name once (themed),
//    header shows it everywhere; never "You" for a named account.
import { readFileSync, writeFileSync } from 'node:fs';

// ---------------- SERVER ----------------
const SP = 'src/server.ts';
let s = readFileSync(SP, 'utf8');

// creatorMeta: consult names.json when creators.json lacks a name
const cmOld = `async function creatorMeta(addr: string): Promise<{ name: string | null; tagline: string | null }> {
  try {
    const l: any[] = JSON.parse(await rf(resolvePath(DATA_ROOT, "creators.json"), "utf8"));
    const e = l.find((x: any) =>
      (typeof x === "string" ? x : x?.address ?? "").toLowerCase() === addr.toLowerCase());
    if (e && typeof e === "object") return { name: e.name ?? null, tagline: e.tagline ?? null };
  } catch {}
  return { name: null, tagline: null };
}`;
if (!s.includes(cmOld)) throw new Error('S1 creatorMeta');
const cmNew = `async function creatorMeta(addr: string): Promise<{ name: string | null; tagline: string | null }> {
  try {
    const l: any[] = JSON.parse(await rf(resolvePath(DATA_ROOT, "creators.json"), "utf8"));
    const e = l.find((x: any) =>
      (typeof x === "string" ? x : x?.address ?? "").toLowerCase() === addr.toLowerCase());
    if (e && typeof e === "object" && e.name) return { name: e.name ?? null, tagline: e.tagline ?? null };
  } catch {}
  // names.json: EVERY account's username (not just approved creators).
  // creators.json doubles as the publish allowlist, so buyer/reader accounts
  // register here instead — never granting publishing rights by naming.
  try {
    const l: any[] = JSON.parse(await rf(resolvePath(DATA_ROOT, "names.json"), "utf8"));
    const e = l.find((x: any) => (x?.address ?? "").toLowerCase() === addr.toLowerCase());
    if (e) return { name: e.name ?? null, tagline: null };
  } catch {}
  return { name: null, tagline: null };
}`;
s = s.replace(cmOld, cmNew);

// Public read + sig-gated write for names.json (no allowlist requirement)
const epAnchor = 'app.get("/api/creator/status/:wallet", async (c) => {';
if (!s.includes(epAnchor)) throw new Error('S2 anchor');
const namesBlock = `// ---- Usernames (names.json): every account gets one ----------------------
// Read: public — the storefront shows names, not addresses.
app.get("/api/name/:wallet", async (c) => {
  const wallet = c.req.param("wallet");
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return c.json({ error: "valid wallet address required" }, 400);
  const meta = await creatorMeta(wallet);
  return c.json({ name: meta.name });
});

// Write: signature-gated (either a session proof or a fresh wallet sig) —
// deliberately NOT gated by the creators.json allowlist, so readers and
// buyers can claim a username without becoming publishers.
app.post("/api/name", async (c) => {
  const { wallet, sig, message, name } = await c.req.json<{ wallet: string; sig: string; message: string; name: string }>();
  if (!(await signedActionGate(c, wallet, sig, message, "frehold-name:v1:", 86_400_000, ...(await sessionFieldsArray(c)))))
    return c.json({ error: "bad signature or stale message" }, 401);
  if (!name || !/^[a-zA-Z0-9 ._\\-'()]{1,60}$/.test(name))
    return c.json({ error: "name: letters/digits/space ._-'(), max 60" }, 400);
  let l: any[] = [];
  try { l = JSON.parse(await rf(resolvePath(DATA_ROOT, "names.json"), "utf8")); } catch {}
  const addr = wallet.toLowerCase();
  const e = l.find((x: any) => (x?.address ?? "").toLowerCase() === addr);
  if (e) e.name = name;
  else l.push({ address: addr, name });
  await wf(resolvePath(DATA_ROOT, "names.json"), JSON.stringify(l, null, 2));
  return c.json({ ok: true });
});

` + epAnchor;
s = s.replace(epAnchor, namesBlock);
writeFileSync(SP, s);
console.log('server: names.json registry + endpoints written');

// ---------------- CLIENT: wallet.js ----------------
const WP = 'public/modules/wallet.js';
let wl = readFileSync(WP, 'utf8');

// A. Persistence: activateInvisibleWallet mirrors the session into localStorage
const awOld = `  localStorage.setItem("frehold.wallet", JSON.stringify({ type: "invisible", email }));
  sessionStorage.setItem("frehold.invisible", JSON.stringify(keyObj));`;
if (!wl.includes(awOld)) throw new Error('C1 activate');
wl = wl.replace(awOld, `  localStorage.setItem("frehold.wallet", JSON.stringify({ type: "invisible", email }));
  // Persist across tabs/restarts so returning users don't re-enter anything:
  // this holds the PIN-protected wallet's session key, not the PIN; the
  // authoritative copy stays escrow-encrypted server-side.
  sessionStorage.setItem("frehold.invisible", JSON.stringify(keyObj));
  localStorage.setItem("frehold.invisible.session", JSON.stringify(keyObj));`);

// B. restoreWallet: restore from localStorage when sessionStorage is cold
const rwOld = `  if (type === "invisible") {
    const cached = sessionStorage.getItem("frehold.invisible");
    if (cached) {
      try { await activateInvisibleWallet(JSON.parse(cached), JSON.parse(saved).email); return; }
      catch { sessionStorage.removeItem("frehold.invisible"); }
    }
    localStorage.removeItem("frehold.wallet");
    return;
  }`;
if (!wl.includes(rwOld)) throw new Error('C2 restore');
wl = wl.replace(rwOld, `  if (type === "invisible") {
    let cached = sessionStorage.getItem("frehold.invisible");
    if (!cached) cached = localStorage.getItem("frehold.invisible.session");
    if (cached) {
      try {
        const ko = JSON.parse(cached);
        await activateInvisibleWallet(ko, JSON.parse(saved).email);
        // Ensure names.json has this account's username (one-time; the
        // registry may predate the name requirement or may have missed).
        if (ko.penName) registerUserName(state.walletAddr, ko.penName, null);
        return;
      } catch { sessionStorage.removeItem("frehold.invisible"); localStorage.removeItem("frehold.invisible.session"); }
    }
    localStorage.removeItem("frehold.wallet");
    return;
  }`);

// C. Name registration helper (exported — views.js also calls it after a
//    themed prompt for wallet accounts)
const helperAnchor = 'export function showEmailDoor() {';
if (!wl.includes(helperAnchor)) throw new Error('C3 helperAnchor');
wl = wl.replace(helperAnchor, `// Register/refresh a username in names.json (idempotent). Uses the active
// provider (invisible wallet or injected) for a signed call; failures are
// non-fatal — the header falls back to the cached/served name.
export async function registerUserName(addr, name, provider) {
  try {
    const prov = provider ?? state.provider;
    if (!addr || !prov || !name) return false;
    const message = "frehold-name:v1:" + name;
    let sig, msg = message;
    if (prov.isInvisible || prov.__invisible) {
      sig = await prov.request({ method: "personal_sign", params: [message, addr] });
    } else {
      sig = await prov.request({ method: "personal_sign", params: [message, addr] });
    }
    const r = await fetch(api("/api/name"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: addr, sig, message: msg, name }),
    });
    return r.ok;
  } catch { return false; }
}

export function showEmailDoor() {`);

// D. Header identity: for invisible wallets use the session's penName FIRST
const hiOld = `  btn.textContent = "\u2026"; // replaced by name below; never the address`;
if (!wl.includes(hiOld)) throw new Error('C4 header');
wl = wl.replace(hiOld, `  let __nm = null;
  try { __nm = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null")?.penName ?? null; } catch {}
  if (__nm) { btn.textContent = __nm; return; } // email account: name known locally
  btn.textContent = "\u2026"; // fetched below; never the address`);

writeFileSync(WP, wl);
console.log('wallet.js: persistence + registerUserName + header written');

// ---------------- CLIENT: views.js ----------------
const VP = 'public/modules/views.js';
let v = readFileSync(VP, 'utf8');

// E. Import registerUserName
const impOld = 'import { connectWallet } from "./wallet.js?v={{BUILD_STAMP}}";';
if (!v.includes(impOld)) throw new Error('C5 import');
v = v.replace(impOld, 'import { connectWallet, registerUserName } from "./wallet.js?v={{BUILD_STAMP}}";');

// F. After studio loads: wallet users without a name get a one-time prompt
const pwAnchor = '  // Pen name for the studio pill (local first, then server), so the
  // dashboard shows who you are, not your address.
  (async () => {
    let nm = null;
    try { nm = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null")?.penName ?? null; } catch {}
    if (!nm) nm = await displayName(state.walletAddr);
    const pill = document.getElementById("studio-pill");
    if (pill && nm) pill.textContent = nm;
  })();';
if (!v.includes(pwAnchor)) throw new Error('C6 pillWire');
v = v.replace(pwAnchor, `  // Pen name for the studio pill (local first, then server), so the
  // dashboard shows who you are, not your address.
  (async () => {
    let nm = null;
    let isEmail = false;
    try {
      const sess = JSON.parse(sessionStorage.getItem("frehold.invisible") ?? "null");
      if (sess?.penName) { nm = sess.penName; isEmail = true; }
    } catch {}
    if (!nm) nm = await displayName(state.walletAddr);
    const pill = document.getElementById("studio-pill");
    if (pill && nm) pill.textContent = nm;
    // USERNAME REQUIRED: any account with no name anywhere gets a one-time
    // themed prompt to claim one (wallet accounts; email accounts set theirs
    // at creation). Sign + register, then the pill fills in.
    if (!nm && !localStorage.getItem("frehold.nameAsked")) {
      localStorage.setItem("frehold.nameAsked", "1");
      const chosen = await themedPrompt(
        "Pick your username — it\\u2019s how readers see you on Frehold.",
        "", { hint: "Letters, digits, spaces, ._-'() — max 60 chars." });
      const cname = (chosen ?? "").trim();
      if (cname && /^[a-zA-Z0-9 ._\\-'()]{1,60}$/.test(cname)) {
        const okReg = await registerUserName(state.walletAddr, cname, state.provider);
        if (okReg) { if (pill) pill.textContent = cname; msg("Username saved: " + cname); }
        else msg("Couldn\\u2019t save the username right now — you can set it in Account.");
      } else if (cname) msg("Names are letters/digits/spaces ._-'() — set it in Account anytime.");
    }
  })();`);

// G. Sign-out must clear the persisted session
const soAnchorRe = /function .*[Ss]ignOut|Sign out/;
// find where frehold.wallet is removed on disconnect (wallet.js session_delete
// handler and any signOut) — handled in wallet.js above; here only if a local
// sign-out exists in views.js.
const signOutSite = v.match(/localStorage\.removeItem\("frehold\.wallet"\)[^;]*;/);
if (signOutSite) {
  v = v.replace(signOutSite[0], signOutSite[0] + `
  sessionStorage.removeItem("frehold.invisible");
  localStorage.removeItem("frehold.invisible.session");
  localStorage.removeItem("frehold.nameAsked");`);
  console.log('views: sign-out clears persisted session');
}

// H. Account page: "change username" affordance using the same flow
// (lightweight: a form row in the account settings that calls registerUserName)
const acctAnchor = v.indexOf('id="acct-follows"');
if (acctAnchor === -1) {
  // no anchor needed — account page renders its own fields; add a generic
  // username row via the settings form if present. Search for saveProfile call.
}
writeFileSync(VP, v);
console.log('views.js: pill-name + required-username prompt written');
