# Frehold Blueprint

The map of the system. **Update this when you change architecture — it is
the difference between a 2-minute fix and a 30-minute hunt.** Written for
future-you and any collaborator/agent working on the code.

## What Frehold is (one paragraph)

A permanent digital-content storefront (books, music, film, art). Standard
storefront UX; blockchain underneath for permanence and true ownership —
NOT a crypto-platform aesthetic. 5% platform fee, contract-capped to only
ever lower. Buyers keep purchases forever (immutable Arweave bytes +
client-held keys); sellers keep 95%.

## Surfaces & where code lives

| Surface | URL | Code |
|---|---|---|
| Storefront (SPA) | frehold.fly.dev / frehold.ar.io | `services/identity/public/` (`index.html` + `modules/*.js`) |
| API server | Fly app `frehold` (port 8787) | `services/identity/src/server.ts` (Hono) |
| Ops dashboard | ops_frehold.ar.io | `public/ops.html` (standalone) |
| Beta signup | beta_frehold.ar.io | `public/signup.html` (standalone) |
| FAQ | faq.html | `public/faq.html` |

**Doctrine: Arweave serves raw bytes; Fly substitutes at serve time.**
Anything with `{{PLACEHOLDER}}` must be (a) baked before Arweave upload
and (b) substituted in the Fly serve path. Currently: `{{WC_PROJECT_ID}}`
(main.js + index.html) and `{{BUILD_STAMP}}` (index.html script tag).

## Frontend modules (public/modules/)

- **main.js** — entry; hash router (`show()`), theme bootstrap pre-paint.
  Routes `account` → dashboard + opens Account tab.
- **helpers.js** — the shared toolbox: `api()` (API base-prefixing — EVERY
  server call must go through it), `msg()` (toast), `themedPrompt()`,
  `THEMES/setTheme`, `avatarGradient`, `escapeHtml` (aliased `eh`).
- **views.js** — all page templates + dashboard panes. Biggest file, most
  edited, most fragile. Panes: Works, Taxes, Account, Customize, Identity.
- **wallet.js** — EIP-6963 discovery, WalletConnect (Tangem!), invisible-
  wallet EIP-1193 shim (signs in-browser via /frehold-signer.js), email door.
- **followsync.js** — `signedCall` (per-action sigs), `acquireSession`
  (half-day session proofs), follow/rename/reprice API calls.
- **keys.js** — x25519 content keypair (THE thing purchases bind to),
  key escrow (PIN-encrypted, client-side encryption), backup export/import.
- **buy.js** — checkout flow. **player.js** — viewer/markdown renderer.
- **tutorial.js** — guided tour.

### Client invariant #1 (caused 4 separate outages)

**views.js imports must be checked after ANY edit touching its top lines.**
The recurring failure class: a symbol is used but not imported from
helpers.js → module-level ReferenceError → whole graph dies → blank page.
Checklist: run `scripts` audit (below) after every views.js edit.

### Client invariant #2

Purchases bind to the **content keypair** (x25519), NOT the wallet
address. Wallet = signing identity only. This is why wallet switching
needs no re-keying — see `/api/account/migrate`.

## Server anatomy (src/server.ts, top → bottom)

- **Cache-busting stamp** — content hash of public/ computed at boot;
  substituted into index.html (`?v=STAMP`). Arweave deploys bake it.
- **`withProjectId()`** — Fly serve-time substitution (`/`, `/modules/main.js`).
- **CREATORS allowlist** — `data/creators.json` (seeded from Docker image at
  boot; git-negated except seed). Publishing requires an entry WITH a pen
  name. Ops panel can add addresses.
- **BETA gates** — `beta.json`: verified emails + pending signups
  (`/api/beta/request|verify|signup`, outbox for codes). Ops approve/deny +
  manual allowlist (email → verified; 0x… → creators.json).
- **Invisible wallet escrow** — PIN-encrypted key blobs keyed by email;
  server never sees key or PIN. Key export always available.
- **SIWE verify** (`/auth/siwe/verify`) — recovered signer is canonical.
- **Catalog** — `catalog.json` on the DATA_ROOT volume; `coverUrl` preferred
  over gradient; delisted filtered from catalog, purchase → 410.
- **Upload/publish** (`/api/creator/upload`) — pen-name gate → envelope +
  vault → optional Arweave (Turbo/x402) → catalog push.
- **`signedActionGate(c, wallet, sig, msg, prefix, windowMs, sessSig?, sessMsg?)`**
  — THE auth gate for creator actions. Message format:
  `prefix + wallet + ":" + window-index`. Session proofs:
  `frehold-session:v1:<addr>:<until>` (≤12h), acquired client-side once per
  half-day. Gates: publish, rename, reprice, profile, collections, revenue.
- **Payments** — `payments.json` intents (status pending→paid/expired),
  USDC verification via viem against chain. Revenue CSV:
  `/api/creator/revenue/:wallet` (paid only, signed).
- **Migration journal** — `migrations.json`, append-only; `/api/account/
  migrate` requires the NEW wallet's signature (impersonation-proof).
- **Ops API** — `/api/ops/auth` (HMAC session, 1h), `/overview`
  (stats + treasury wallets array), `/delist|undelist`, `/signups` +
  approve/deny, allowlist add, **`/transfer` (controller-signed SOL send
  via @ar.io/sdk `sendAndConfirm`)** — the ONLY money-moving endpoint.
- **Deploy modes** — env-gated one-shot processes, then `process.exit()`:
  `FREHOLD_DEPLOY_STOREFRONT=1` (full public/, manifest → ArNS '@'),
  `FREHOLD_DEPLOY_OPS=1` (ops.html → undername 'ops'),
  `FREHOLD_DEPLOY_BETA=1` (signup.html → undername 'beta').

## Money rules (doctrine — never violate casually)

1. **Services never hold funds.** USDC goes buyer → creator (+fee dest) on-chain.
2. **The only server-initiated money movement** is ops `/transfer`, funded
   solely by the Solana controller key (server-held), with address whitelist
   rails. Tangem/Solflare keys NEVER touch the server.
3. **Reporting is read-only** (revenue CSV = ledger dump, no math invention).
4. **Fee destinations:** `FREHOLD_FEE_ADDRESS` (unset → publisher-key derived
   fallback). `FREHOLD_OPERATOR_EVM_ADDRESS` = Tangem `0x91Bf…3cD6` — pure
   ops AUTH, never a money destination.
5. **Fee is capped at 5%, can only ever lower** (contract-enforced).

## Keys & wallets (who holds what)

| Wallet | Address | Purpose | Custody |
|---|---|---|---|
| Tangem (personal) | `0x91BfE5b4F37b0E4084B1911D192e0D94b8F43cD6` | ops auth, personal | hardware |
| Publisher key | from `FREHOLD_PUBLISHER_KEY` | Arweave license sigs, x402 USDC-on-Base (deploys), fee fallback, POL | software (server env) |
| ArNS controller | `Ft3dw3DoAF6ab1Ma6CS3k2E5wVTZeS4qsF1wNF9zwJQi` (keyfile `~/.local/share/frehold/arns-controller.json`) | signs/ pays Solana setRecord (rent!) | software (local file) |
| Solflare | `ELaGti8jGd7GTpwrBYytokxo48GG2Wvwp5ZYFPHcTEWf` | HOLDS THE ANT (token `DWJscXQ…`), 0.069 SOL | user wallet |
| Fee/revenue wallet | `FREHOLD_FEE_ADDRESS` (unset) | 5% fee destination; future = 2nd Tangem | TBD |

Undernames: `@` storefront, `ops`, `beta` (ar.io allows 10). New undername
needs controller rent (~0.0015 SOL) — check balance before blaming code.

## Deploy pipeline (order matters!)

1. Edit + verify locally: `npm test` (23), esbuild bundle check, node --check
   on touched modules, **served-bytes grep after deploy** (see rituals).
2. Arweave: `FREHOLD_DEPLOY_STOREFRONT=1 npx tsx --env-file=.env src/server.ts`
   (~$0.19 x402) → manifest TXID printed → ArNS flips in ~60s.
3. Git push → **CI builds ghcr.io/wolfethyst/frehold:latest** (~2-3 min).
4. **WAIT FOR CI** (check Actions or image timestamp) THEN:
   `fly deploy -a frehold --image … --strategy immediate`.
   - Known race: deploying before CI finished serves the OLD image. This
     has bitten twice. Verify served bytes, retry once if stale.
5. VERIFY BOTH SURFACES: grep the served file for your change on
   frehold.fly.dev AND frehold.ar.io. Cache-busting stamp (`?v=`) rotates
   on content change — browsers self-heal, no more ghost hunts.

## Verification rituals (do these, always)

```bash
npm test                                              # 23 must pass
npx esbuild src/server.ts --bundle --platform=node --format=cjs \
  --outfile=/tmp/s.cjs --external:$(all-heavy-deps)   # catch TS/route errors
node --check public/modules/views.js                  # after any client edit
# after deploy: confirm change in SERVED bytes on both surfaces:
curl -s https://frehold.fly.dev/modules/views.js | grep -c NEW_SYMBOL
curl -s https://frehold.ar.io/modules/views.js  | grep -c NEW_SYMBOL
```

Hard-learned failure modes (each bit us once):
- views.js import loss → blank page (check imports!)
- div imbalance in template strings → invisible panes (count `<div`/`</div>`)
- fly deploy racing CI → old image served (wait for CI)
- claiming "deployed" without grepping served bytes (always verify)
- Python `str.replace` defaults to ALL occurrences (count=1 when it matters!)

## Env (Fly secrets + local .env parity)

`FREHOLD_PUBLISHER_KEY`, `RPC_URL`, `WC_PROJECT_ID`, `REGISTRY_ADDRESS`
(Polygon LicenseRegistry `0x435A80783E6a5C09DACb1b3746Aa913FE9DcF1D0`),
`FREHOLD_ARWEAVE_KEYFILE_JSON`, `FREHOLD_ANT_PROCESS`, `FREHOLD_ANT_KEYFILE`,
`FREHOLD_ANT_TTL`, `FREHOLD_OPERATOR_EVM_ADDRESS` (Tangem), `FREHOLD_SOLFLARE_ADDRESS`,
`FREHOLD_CONTROLLER_ADDRESS`, plus `FREHOLD_FEE_ADDRESS` (slot reserved).

CORS allowlist: frehold.ar.io, ops_frehold.ar.io, beta_frehold.ar.io,
frehold.fly.dev, localhost:8787. Add new undernames to the CORS list.

## Open work (as of this writing)

Mobile responsive pass (beta blocker) → PWA → first real purchase E2E
(buy own title from second wallet — Mom?) → avatar upload UI in Customize →
ops user drill-downs + transaction history → `FREHOLD_FEE_ADDRESS` when the
second Tangem arrives → wait-for-CI step in deploy ritual → beta by Christmas.

## Post-quantum readiness (assessed 2026-12-06)

Assumption on the record: all current key material (wallet ECDSA, x25519 content
wraps, PBKDF2 escrow) is classical. Exposure ranking:
1. x25519 wraps + permanent public Arweave bytes = "harvest now, decrypt later" risk.
   Mitigation path: hybrid classical+PQ (ML-KEM) RE-WRAP campaign — same machinery
   as the wallet-switch/library-rebind feature. No re-upload needed.
2. Wallet ECDSA = ecosystem-wide migration; we just swap the verification lib.
3. SHA-256 derivation and AES-GCM content encryption: quantum-resistant as-is.
Action rule: revisit when consumer wallets ship post-quantum signing, or if a
credible break of ECC is demonstrated. Do NOT vendor experimental PQ libraries
into money/content paths before then.

## PRE-BETA STABILITY CHECKLIST (2026-12-06, carried into next session)
Canonical address decision: promote frehold.ar.io (perma-purchasable via ArNS)
as THE public URL; fly.dev is ops/fallback only.

Ordered by priority:
1. FINISH CART + PURCHASE SIGNATURES (in-flight, spec at end of last session):
   payments.js checkoutCart (one intent -> USDC transfer -> ONE
   frehold-buy:v1:<titleIds>:<intentId>:<dayWindow> sig -> per-title wraps),
   attach sigs to single-buy paths in buy.js/payments.js, E2E (unsigned 401 /
   signed 200 / cart-of-2 one sig), deploy via deploy-fly.sh + Arweave.
2. STATE DURABILITY: move catalog/ledger/creators/beta/feedback JSON files off
   raw-volume writes -> SQLite (transactional). Biggest corruption/outage risk
   at ANY volume. Half-day work. Prereq for any future Akash move.
3. LIBRARY-RECEIPTS RESTORE: "Restore library" button (scan Arweave wrapped-key
   backups by buyerAddress + rebuild local receipts). Completes device-loss
   recovery story; without it recovery looks broken to humans.
4. LIVE-FIRE TESTS (Caiden, before beta doors open):
   a. Two-browser wallet-derivation test (clear site data -> derive -> compare
      frehold.keypair secret across browsers).
   b. First real purchase E2E with funded second wallet (buy on one device,
      read on the other).
   c. Mom test: beta signup -> approve in ops -> email account -> purchase+read.
5. PAYMENT POLLING HARDENING: add jitter + backoff to intent polling (cheap
   now, prevents thundering-herd at any real volume).
6. KNOWN COSMETIC BACKLOG (post-beta ok): reader wikiLink/callout rendering,
   PWA/manifest, avatar uploads in Customize, ops transaction-history views.

DECENTRALIZATION LADDER (post-beta): state -> Arweave signed manifests,
own domain via ArNS, then Akash once server is stateless (hosting becomes
fungible; run Fly+Akash simultaneously behind same manifest for redundancy).
