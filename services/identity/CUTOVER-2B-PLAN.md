# Cutover Part 2B — Route Conversion Plan (execution-ready)

State at handoff: store layer COMPLETE + functionally tested (commits
f966e14, 0497ee9). Migrator rehearsed GREEN against real prod snapshot.
server.ts still runs on JSON helpers — this plan converts it.

## Conversion strategy (decided this session)

Convert at the HELPER BOUNDARY, not route-by-route. The 12 JSON helpers
become store-backed adapters with IDENTICAL signatures/shapes, so route
bodies stay untouched wherever they call helpers. Only routes with INLINE
file IO need direct surgery.

### Phase 1 — helper adapters (server.ts, one contiguous block):

1. `catalog()` → `store.catalogGet()` — BUT it also does a creatorAddress
   backfill from vaults for legacy rows; the DB column makes this dead code
   (migrator already backfills). Drop the backfill, return store shape.
   NOTE: verify every consumer uses cat.titles[] fields by the same names
   the store returns (id/title/blurb/priceUsd/creatorAddress/mediaType/
   arweaveTx/storageMode/currentEdition/publishedAt...) — store.ts was built
   to match, spot-check 3 consumers.
2. `saveCatalog(cat)` → per-diff store calls. CALL SITES: upload, update,
   rename, reprice, edition, delist, undelist, ops delist — each does
   read-modify-write; convert each to its specific store fn (catalogUpsertTitle
   already covers title-level mutations; delist needs a store fn: add
   `titleDelist(id, reason)` + `titleUndelist(id)` to store.ts first).
3. `paymentsLedger()`/`savePayments()` → shape adapter over intents:
   read: `{v:1, intents: rows.map(rename snake_case→camelCase, nest perTitle
   from intent_titles)}`. Write: every savePayments caller must become
   specific calls (paymentIntentCreate / markPaid / expireStale) — the
   read-modify-write pattern is NOT portable; routes: /api/payments/intent,
   intent/:id (watcher status flip), purchase, gasless relay. Write the
   camelCase mapper carefully; money path — battery after EACH.
4. `followsMap()`/`saveFollows()` → followsFor/followToggle; the JSON
   read-modify-write in POST /api/follows/:addr becomes toggle + label param.
5. `betaDb()`/`betaSave()` — HARDEST adapter: beta.json is one bag
   {verified[], pending{}, signups{}}. Split:
   - verified[] → betaVerified(email)
   - pending{} → needs store fns: betaCodeIssue(email, code) [store the
     SCRYPT HASH+salt like the migrator does, not the raw code — the JSON
     era stored raw codes; SECURITY UPGRADE: issue scrypt(code,salt)], 
     betaConsumeCode(email, code) EXISTS already (update it: return
     enum for expired/tries-exceeded), betaPendingDelete(email).
   - signups{} → signupAdd EXISTS. /api/beta/signup route calls signupAdd.
   - /api/beta/request + /api/beta/verify rewrite inline (rate limits use
     the in-memory Maps already present; keep them).
   - OUTBOX: /api/beta/outbox reads an in-memory array? (verify — it was
     operator-mode artifact; if it reads beta.json pending, map to DB reads).
6. `creatorsList()` → SELECT address FROM profiles (allowlist == profiles
   row: ops allowlist route adds profile row; approve flow uses
   signupApproveToCreator). KEEP isAuthorizedCreator signature (takes list).
   /api/ops/allowlist POST → profileUpsert for new entries.
7. `creatorMeta(addr)` → profileGet + userName fallback chain (name ||
     usernames.name || null), return {name, tagline: bio}.
8. `names.json` IO in /api/user/name → userNameClaim (EXISTS; returns
   {ok,error} — map errors to the route's 409/422 shapes).
9. `escrow` file IO in POST+GET /api/wallet/escrow* → accountGet/accountPut.
   POST: existing-row check via accountGet; verifier compare against
   pin_verifier_hash; rotation-code path uses betaCode* fns; write via
   accountPut. GET: accountGet. The onboarding POST flow after this uses
   the same. escrowPath() dies.
10. `feedback.json` → feedbackAdd/feedbackList/feedbackSetStatus (EXISTS).
11. `dmca-notices.json` + `strikes` in ops delist/undelist → dmcaAdd/
    strikeIncrement (EXISTS). delist also calls saveCatalog — coordinate
    with phase-1 #2.

### Phase 2 — surgical routes (inline IO):
/api/beta/request, /api/beta/verify, /api/beta/signup, /api/wallet/escrow,
/api/wallet/escrow/:email, /api/user/name, /api/feedback, /api/ops/feedback,
/api/ops/feedback/status, /api/ops/delist, /api/ops/undelist,
/api/ops/signup/approve+deny, /api/ops/allowlist, /api/ops/overview
(partially via opsOverview).

### Phase 3 — gates after each store-group conversion:
- npx vitest run (52) — note: tests boot the server; store.ts bootstraps
  schema into FREHOLD_DATA_DIR — tests need a FRESH temp data dir per run
  (check vitest setup.js; if tests share data/, the schema CHECKs collide
  across runs — set unique tmp dir per test process).
- store functional test (the -e script pattern from this session)
- boot server with tsx, curl: /api/catalog, /health, /api/search?q=wolfe

### Known-shape notes (verified this session):
- intents columns: NO updated_at (bit me once; the payment fns are fixed).
- feedback: NO updated_at either.
- catalogs consumers expect camelCase; store returns camelCase already.
- /api/creator/profile writes creators.json entry AND is gated on
  isAuthorizedCreator — becomes profileUpsert, gate UNCHANGED.
- catalog() backfill loop becomes dead code (migrator handles legacy).

## Part 3 — Cutover night (AFTER 2b battery is green):
1. fly scale count 0 (or maintenance flag) — freeze writes.
2. Snapshot data dir: fly ssh console --command="tar -C /data -czf - ." > backup
3. On the machine: run migrate.mjs against /data (node db/migrate.mjs with
   FREHOLD_DATA_DIR=/data) — expect 26+ inserts, committed.
4. Deploy SQLite build (CI auto-deploys on push; or deploy-all.sh).
5. fly scale count 1 back. Verify: /api/catalog, /health, buy flow smoke.
6. JSON files stay on volume as read-only backup. DO NOT delete.
7. Dual-deploy + byte-verify Arweave mirror per standing policy.
