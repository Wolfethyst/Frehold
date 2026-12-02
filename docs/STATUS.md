# Frehold — Status & Notes

*Working notes for Caiden. Evenings-only, no deadlines. Rebuilt Nov 29 2026
after a backup failure cost the original tree — specs survived in chat, code
rebuilt against the same tests. Lesson: commit to a remote.*

## Current state (all tests green)

- **contracts/** — ProfileRegistry, 12/12 forge tests. North-star proofs:
  deployer cannot unlink wallets, profile cannot be deleted/overwritten,
  third parties cannot move wallets, wallet-change survival works.
- **packages/license-verifier/** — 5/5 tests. Publish→wrap→unwrap round trip
  proven; casual sharing dies; publisher binding + sha-256 integrity hold
  across arbitrary mirrors. (Note: @noble v2 requires `.js` import specifiers.)
- **services/identity/** — 3/3 tests. SIWE verify requires recovered signer
  to match declared address; registry reads best-effort (signature is the
  security boundary).

## Remaining before dogfooding

- [x] Deploy ProfileRegistry to Amoy — LIVE at 0x579F6a25F9b8EdE8077E25CE32c25d6E535eFeAe (block 54338102, Dec 1 2026)
- [x] MAINNET DEPLOYED: ProfileRegistry at 0x435A80783E6a5C09DACb1b3746Aa913FE9DcF1D0 (Polygon 137, Dec 1 2026). Amoy copy at 0x579F6a... remains as sandbox.
- [ ] Relayer stub submitting encoded calldata (encoders exist in RegistryClient)
- [ ] Dogfood: Tangem SIWE sign-in → link → export → wallet change → verify
- [ ] Minimal reader app consuming license-verifier
- [ ] Encrypt BBA prologue PDF; sell one copy to a friend manually

## Rules

- Chain is source of truth; company is a cache.
- No admin entrypoints, no proxy, no pause.
- Key export always available, prominently.
- Points are ordinary save data, never tokens.

## Settled decisions

- **Payments (Nov 2026):** price-in model adopted. List price INCLUDES card
  processing; creator net = list x (1 - frehold fee) - processing, with the
  frehold fee defined as % of LIST PRICE in the contract. Optional crypto
  (USDC/Polygon) checkout may be priced slightly lower (zero processing cost).
  No customer surcharges at checkout. Card costs live in the merchant layer,
  never in the audited fee contract.

## Audit pass (Dec 2 2026, post-context-loss recovery)

- All suites green: contracts 12/12, verifier 5/5, identity 3/3, **CLI 2/2**.
- Fixed lost-session omission: `@frehold/license-verifier` was imported by
  `services/identity` but never declared in package.json (broke `npm run start`).
  Wired as `file:` dependency; server boots clean.
- Audit findings, CLI (built in the lost session):
  - Round trip publish→sell→read passes through real subprocess invocations.
  - `serde.ts` Receipt interface: `wrappedContentKey` uses the raw encoded
    object from `encodeWrapped()` — internally consistent.
  - `entry.ts` re-exports `verifyAndDecrypt` + `ownershipChallenge` for the
    future browser reader.
- Everything committed + pushed as of this pass.

## CLI usage (Phase 1 sale path — no store required)

```sh
export FREHOLD_PUBLISHER_KEY=0x…   # publisher signing key
frehold keygen                     # buyer side → keys.json (KEEP PRIVATE)
frehold publish book.pdf            # → envelope.json (→ Arweave) + vault.json (PRIVATE)
frehold sell title.vault.json --to buyer-keys.json --buyer-address 0x… → receipt.json
# buyer: frehold read receipt.json envelope.json --keys keys.json --sig <wallet sig over challenge>
```

## Planned: invisible wallets & creator dashboard (Dec 2026, pre-beta)

### Buyer embedded wallets ("dual doors" — frictionless)
- Door 1 (default): email login → service provisions an invisible embedded wallet
  (MPC pattern, e.g. Web3Auth/Privy-style) bound to the profile; buyer never
  sees "wallet" unless they want to.
- Door 2 (opt-in): bring your own wallet — Tangem/MetaMask — linkable to the
  same profileId via linkWallet (already built + battle-tested with the ring).
- Key export ALWAYS available, prominent (rule). Embedded wallet is a
  convenience layer, never custody of identity.
- Purchase keys wrap to the PROFILE's buyer keypair (localStorage X25519),
  which already exists and works — the embedded wallet is for identity +
  ownership signing, not a new crypto model.

### Creator dashboard
- Creator sign-in = same wallet doors (creator is just another profile).
- Needs: list title → publish flow (encrypt → envelope → Arweave upload →
  catalog entry), sales view, payout address config.
  SETTLED + AFFIRMED (Dec 2 2026): OPERATOR-PAYS-STORAGE. Implemented: the
  publish flow uploads envelopes to Arweave via ArDrive Turbo (token-authed,
  fiat credits, one Frehold account) at publish time. Fee folds into list
  price like card fees; creator share deduction begins once the payment
  contract exists. Creators never touch AR — no crypto at onboarding, ever.
  Cost-risk analysis: storage is pay-once (no recurring rent) and pennies
  for book-class files; cost scales with PUBLISHES not sales, but the floor
  is trivially covered once profitable. Escalation ladder if unsold
  publishes ever outrun revenue: (1) price floor for auto-Arweave publish,
  (2) prepaid creator deposit balance at payment-contract era, (3) allowlist
  caps (already in place). EXCEPTION: large media (games, far-future) may
  require the deposit model + CDN bandwidth passed through — an
  operations-layer slider, no protocol change. Unconfigured token ->
  storageMode "local", publish still succeeds; vaults/catalog record
  arweaveTx + storageMode for later backfill.

### Sequencing (REVISED Dec 2026 — Caiden's call)
1. Storefront polish (visual + flow completeness)
2. Creator dashboard (list/publish/sales views) — Caiden dogfoods the FULL
   creator flow himself before any sale: same tooling any other creator uses,
   so bugs/annoyances surface on founder, not on creator #002.
3. Payment/split contract — DEFERRED until treasury Tangem cards arrive.
   Ownership model: Valve-style PRIVATE COMPANY (Caiden + wife as owners,
   others possibly later). Treasury = dedicated card set held by the owners;
   deploys once, correctly, when hardware is in hand. Manual payments fine
   for beta until then.
4. Embedded wallets (buyer frictionless door)
5. Sale #001 — happens only once the whole flow is polished; no manual-CLI-
   shortcut-to-first-sale. Content readiness is a parallel track.

## Asset build recipes (Dec 2 2026)
- `services/identity/public/frehold-verifier.js`: esbuild-bundle
  `packages/license-verifier/src/index.ts` → ESM. Entry must live INSIDE the
  package (esbuild resolves node_modules from entry location).
- `services/identity/public/noble-x25519.js`: esbuild-bundle
  `packages/license-verifier/src/browser-x25519.ts` (which re-exports
  `x25519` from `@noble/curves/ed25519.js`) → ESM, format=esm.
  Previous broken copy was an IIFE with no exports → `x is undefined`.
- Regression rule: after ANY bundle change, verify with
  `node -e "import(...).then(m=>Object.keys(m))"` before pushing.

## MILESTONE (Dec 2 2026)
First fully-GUI, hardware-wallet-verified purchase loop COMPLETED by Caiden:
buy in browser (Tangem ring via WalletConnect) → key-wrap → receipt →
library → local ownership proof (personal_sign) → decrypt → read.
Every layer exercised and fixed. The thesis works end to end.

## Go-live plan (post-beta)
- Local beta first: dashboard + payments + embedded wallets, polished.
- THEN public: Arweave Permapages for the static shell (on-brand permanence),
  Cloudflare as fast mirror; identity service runs wherever the operator runs it.
- Remaining pre-beta: creator dashboard (Arweave wallet integration,
  operator-pays-storage model), payment/split contract, embedded wallets
  (invisible crypto for non-crypto users), Tangem WC resilience.

## Theft protection (Dec 2 2026)
- Session-level library unlock: ONE wallet signature per 12h session; all
  reads reuse the proof (keyed to wallet; switching wallets re-verifies).
- Lockable library: device-local passphrase seal (PBKDF2-600k -> AES-GCM)
  over the decryption keypair. Lock clears session proof. Local-only by
  design: no revocation server exists (nor can it, given no-phone-home).
- Threat framing: theft defense lives at DEVICE (lock/passphrase/OS) and
  IDENTITY (hardware wallets, on-chain unlinkWallet). Reading is cheap;
  acting (publish/buy/link) always requires fresh signatures.

## Resale/trading design (OPEN — next major feature)
Resale collides with "verify locally, no phone-home." Sketch:
- A trade is valid iff the on-chain license contract transfers ownership.
  Buyer-side verification must read the CHAIN (allowed — chain != Frehold
  server) to confirm the receipt's ownerAddress matches current owner.
- This requires the LICENSE CONTRACT to exist (currently licenses are
  receipt-local records; ownership is implied by wrapped keys).
- Anti-theft for resales: seller must prove wallet control at sale time
  (fresh signature), and transfer happens via contract (irreversible,
  attested). Stolen-laptop reading exposure stays bounded (device-local).
- RIGHTSHOLDER ROYALTY hook lives here too: transfer events feed resale
  royalties — the original carrot design.
- CONCLUSION: resale is the feature that FORCES licenses on-chain; treat
  the license contract + transfer verification as the resale epic.

## Invisible wallet — EMAIL DOOR (Dec 2 2026)
- Third door in the wallet modal, marked "recommended for most people".
- Client-side keygen (viem generatePrivateKey), PIN-encrypted LOCALLY
  (PBKDF2-600k -> AES-GCM), server escrows ONLY ciphertext keyed by email.
  Server never sees key or PIN. Restore = email+PIN from any device.
- Session lifecycle: decrypted key cached in sessionStorage (refresh-free,
  closing browser re-locks -> PIN once per browser session).
- Rotation protected by PIN-derived check string (hijack test: 409 proven).
- NEXT (queued, not blocking): email verification flow to close the
  "knows-the-email" enumeration gap; key EXPORT button on Account page
  (the standing rule); move invisible-wallet creators into creators.json
  workflow docs.

## Storefront ES-module refactor (Dec 2 2026)
- index.html's 674-line inline script split into public/modules/:
  state.js (shared mutable state + session proof), helpers.js (toast/b64/
  verifier loaders), keys.js (X25519 keypair + EXPORT/IMPORT backup),
  wallet.js (EIP-6963 + WC + invisible email door), lock.js, buy.js,
  read.js, publish.js, views.js, main.js (window wiring + boot).
- Verified: esbuild bundle-resolves all imports; server smoke-boots and
  serves every module; WC_PROJECT_ID substituted for /modules/main.js too.
- KEY EXPORT SHIPPED (the standing rule): Account page now exports a
  frehold-backup-*.json containing the X25519 keypair + library receipts,
  and imports it back on any device. Locked libraries must unlock first.
- Identity service tests now run against an ISOLATED temp data dir
  (mkdtemp) with their own creators.json + test publisher key — the real
  operator data/ is never touched by tests.

## Multi-media roadmap note (Dec 2 2026)
Direction confirmed: Frehold sells media, not just books. Near-term wording
changed from "bookstore" to medium-neutral ("titles/shelves"); reader app
must grow per-medium rendering (books first; audio/video players later;
games far-future per the scaling/architecture notes above). Protocol is
already medium-neutral (bytes + wrapped keys); only reader UX changes.
