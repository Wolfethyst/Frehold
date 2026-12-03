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
  REVISED PRICING STACK (Dec 2 2026, evening strategy session — SUPERSEDES
  operator-pays as first principles). FINAL MODEL: CREATOR-PAYS STORAGE as a
  ONE-TIME, per-SIZE, DOLLAR-DENOMINATED upload fee on the publish screen —
  transparent one-liner ("covers permanent storage, forever; no renewals").
  Creators never make an Arweave wallet or touch AR/Turbo; Frehold's operator
  wallet signs uploads as an invisible implementation detail. Rationale:
  prices can only ever go DOWN on Frehold (waiving a fee later is a gift;
  adding one later is a betrayal) — so charge honestly for physics first, and
  if scale + margins allow, "permanence is on the house" becomes a dated,
  celebrated, one-way announcement. SUBSCRIPTIONS BANNED, both sides, forever
  (standing rule; membership-tier ideas rejected).
  - Fee shape: size tiers (<10MB / <100MB / <1GB …), driven by the real
    Turbo price quote; logged + revisited when reality disagrees.
  - OPTIONAL FLAG, undecided: first title free (conversion vs purity).
  - Revenue: Frehold keeps 5% of INITIAL sales only (hard cap, encoded in
    the fee contract when written; overview's 1% target stays the ambition).
    RESALES UNTOUCHED, forever — abstention to be encoded structurally in
    the resale/license contract era. Sustainability analysis: marginal cost
    per delivered copy ~= zero (Arweave gateways serve free), no warehouses,
    so 5% funds only tiny infra + founder time; the real variable is GMV.
  - Arweave wallet ops: one Wander wallet (address recorded below), Turbo
    credits auto-top-up on threshold once volume justifies it; wallet holds
    no custody of anything value-critical (blast radius = prepaid credits).
    Keyfile lives on the production host, chmod 600, non-served path, never
    in repo/chat/cloud-sync.
    ARWEAVE OPERATOR WALLET (public address, safe to record):
    61w-kZ9c7ZMaKCGTVJFFJIaJF-eLx5tpzQlI2EGAwUA (Wander wallet, imported
    into ArDrive; Turbo credits top-up via console.ar.io/topup or the
    ArDrive app — turbo.ardrive.io is a raw API endpoint, not a website).
  - INTEGRATION CORRECTION (Dec 2): the Bearer-token upload code was wrong —
    Turbo authenticates by SIGNING with the wallet (official @ardrive/turbo-sdk,
    ArweaveSigner + keyfile), no API key exists. SDK rework queued (next).
  - Graceful fallback unchanged: unconfigured -> storageMode "local", publish
    succeeds; vaults/catalog record arweaveTx + storageMode for backfill.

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

## Media expansion & streaming philosophy (Dec 2 2026, planning session)

- MULTI-MEDIA confirmed direction: books first, then comics/music, video
  later, games far-future. Protocol is already medium-neutral (bytes +
  wrapped keys); only reader UX changes per medium.
- BANDWIDTH ANSWER (recorded): Arweave storage is pay-once; RETRIEVAL costs
  the uploader NOTHING forever — gateways (ar.io network) serve at their own
  expense. Marginal cost per delivered copy ~= zero. Optional CDN fronting
  is rented acceleration for hype windows only (immutable content-addressed
  blobs = trivially cacheable), purchasable in an afternoon, and ANY party
  may mirror (bytes verify against TXID). Arweave is the origin + guarantee;
  CDN is a replaceable convenience.
- STREAMING (future, video era): feasible as "a lens over owned purchases,"
  never the ownership model. BUY-THEN-STREAM, never stream-only rental —
  a purchase must survive Frehold's death (downloads stay primary forever;
  if a redesign ever buries the Download button, that's the drift alarm).
  Technical shape: publish-time transcoding into HLS renditions (3-5x storage,
  covered by the per-size fee), segment manifests beside the envelope on
  Arweave, buyer's library shows Stream as SECONDARY to Download.
  CREATOR TOGGLE MODEL (Caiden's idea, adopted): streaming is a creator-
  elected publish option with a proportionally larger upload fee — the
  cost-causer pays; optional later "stream-enable" upgrade of a proven title
  = second upload fee, catalog gains streamable:true + hlsManifestTx.
  Codec note: prefer VP9/AV1 to dodge patent-licensed HEVC/AAC terms.
- SEQUENCING: books prove it -> audio (same reader pattern, no streaming
  needed) -> video era brings the streaming toggle -> games crown it.

## Resale epic — settled design (Dec 2 2026, planning session; pre-contract)
The marketplace ships DARK (FREHOLD_MARKETPLACE flag) until real listings exist.
Settled shape, so the license-contract epic starts from a complete picture:
- LISTING-BASED resale, not peer negotiation: owner lists at a price like a
  creator publishes; buyer clicks Buy exactly like the primary store. No
  offers/auctions (deliberately — invites haggling + flipper culture), no
  address-entry risk (platform mediates key re-wrap through the service,
  same as primary purchases). Locked-while-listed: listing locks the
  seller's read access until delisted/bought (prevents double-dip; the
  seller's old marked EXPORTS are unaffected — GOG caveat, priced in).
- LOAD-BEARING REQUIREMENTS: (1) chain-verify ownership at READ time
  (receipts become caches, not proof — resale is what forces licenses
  on-chain); (2) an explicit reWrappedTo(newBuyerKey) contract event so the
  reader confirms current key-holder == current license-holder.
- FREE TITLES ($0) DO NOT CREATE RESELLABLE LICENSES — prevents
  free-title farming listings.
- DOUBLE-KEEP analysis (owner resells but keeps their old export): NOT a
  threat. Seller nets a small personal-use discount; creator earns initial
  sale + resale royalty (paid twice); buyer gets the verifiable original.
  The license is the scarce good; plaintext is paper. No mitigation needed.
- FLIPPERS: structurally starved, no countermeasures needed. Primary store
  always sells at list price (infinite mint — no scarcity gaps); rational
  resale price is below primary; above-list resale, if it ever happens,
  still pays the creator royalty. No price-history/trending widgets anyway.
- Royalty is a publish-time creator decision; claims/rightsholder epic must
  share license-contract state (claim routing of resale royalties).
- Anti-piracy/export stance: EXPORT WATERMARKING (client-side, mark at
  decrypt-save only; in-player reading NEVER marked) — protocol-level
  capability, CREATOR-OPTIONAL, DISCLOSED AT EXPORT, OFF BY DEFAULT, NOT IN
  v1. Receipt format reserves the field now. Casual sharing is dead via
  identity-bound encryption; determined exfiltration accepted (GOG model);
  no surveillance, no forensic phone-home, ever.
- PLAYERS: Frehold content needs protocol-aware players (inherent), but the
  protocol is open (verifier package publishable to npm) — anyone can build
  one forever; buyers may transcode decrypted copies freely. Protocol
  stability (receipts valid forever) is a promise, not a preference.

## Pricing policy additions (Dec 2 2026)
- PRICE CHANGES SPLIT THREE WAYS: (1) creators repricing own titles —
  FREE, forever, basic retail; (2) creator flash-sales/early-bird —
  fine, creator-driven marketing, early supporters win; (3) PLATFORM-
  SCHEDULED STORE-WIDE SALES — REJECTED as standing policy: scheduled
  discounts train buyers to wait (Steam-sale trap), contradict honest-
  pricing brand, and synchronize a catalog-wide value dip (the one
  self-built flipper lever). "Prices are honest all year. Individual
  creators can discount whenever they like — Frehold itself never trains
  you to wait." No inventory-cost rationale exists anyway (pay-once
  storage, creator-funded).
- Community: FOLLOW/FAVORITE creators (settled same night) — see commit;
  client-side follow list, Following section in storefront.

## FOUNDING COMMITMENTS (Dec 3 2026, doctrine session)
MISSION (leads all future docs): Frehold exists to prove that resellable
digital goods and permanent licenses can be profitable. Revenue sustains
the proof; it is not the purpose of it. The proof must look boring —
success via hype/speculation would falsify the thesis.
- PLATFORM IDENTITY: a MEDIA DISTRIBUTION PLATFORM, never a social
  platform. Feature test: "does this help a work reach a buyer, or does
  it harvest attention?" Posts stay creator-page announcements; NO
  global feeds, no engagement metrics — that's the drift alarm for this
  lane (parallel to "downloads stay primary" for streaming).
- SUBSCRIPTIONS: banned, both sides, forever. Creators may run Patreon
  elsewhere; Frehold never builds recurring-revenue machinery. No
  "tip to unlock" either — tips must never gate content.
- TIPS: 100% to creator, ZERO platform cut, ENCODED in the payment
  contract (verifiable constant, not policy). Frehold ideally never
  HOLDS tip funds (contract routes buyer->creator directly). Rail-
  routing: crypto to crypto-wanting creators, fiat to fiat-wanting —
  four-cell desire matrix, mismatches need conversion (off-ramps are
  the ugly one, KYC/fees/latency). Pilot-era simplification: one rail
  per transaction, no auto-conversion; revisit at volume.
- MARKETING DOCTRINE: SHOW, don't tell. No comparative advertising, no
  dunking on Amazon/Gumroad, no "we're better" claims — the product is
  the argument; receipts recruit. Video demo format: buy -> read ->
  "this file can never be taken away" -> registry link. No crypto-zoo.
- CRYPTO-ZOO PROHIBITION (explicit, platform-wide, permanent):
  No platform/utility/reward tokens of any kind. No NFTs, no
  collectibles, no limited-edition scarcity plays. No speculation
  features (price history, rarity, floor prices, trading dashboards).
  No crypto promotion/partnerships/airdrops. No token-gated content.
  Blockchain is PLUMBING (Polygon records, Arweave storage) — never
  a product, never a presence. Buyer flow for normal users contains
  ZERO crypto: email+PIN account, card payment, no wallet required.
  Crypto is an implementation detail and an optional door. Positioning:
  "permanent version of standard distribution platforms, not a crypto
  zoo." One-liner: we use permanent public infrastructure the way a
  bank uses a database — you'll never be asked to buy, hold, trade,
  or care about a token.
- RESALE UNDERCUT STRESS-TEST (passed on paper): can the used market
  undercut primary? Only if design is passive — every precondition is
  already countered: encoded royalties (creator paid on every resale),
  used supply capped by definition (every used copy was a paid new
  sale), infinite mint (used can only discount primary, never replace),
  time-value segmentation (launch buyers pay new), creators reprice
  freely (used premium self-clears), quiet marketplace merchandising
  (no used-price badges on store cards). SHARP EDGE to monitor: short
  consumable works face fastest resale velocity (near-perfect
  substitutes) — treat as per-title pricing wisdom, NOT platform
  restrictions.
- CREATOR INCENTIVE AUDIT: terms are the strongest in the industry
  (95%, permanence, resale royalties, no lock-in). The two REAL gaps:
  (1) no audience — pilot pitch is DIVERSION not discovery ("you
  already have readers; send them here, keep more of every sale");
  (2) NO PAYMENT RAILS YET — the load-bearing creator incentive; even
  a manual interim weekly settlement ("operator reconciles and pays
  out") is a legitimate pilot-era answer and must precede real creator
  recruitment. Dogfood sale #001 is the case study that recruits #002.

## BETA LAUNCH PLAN (Dec 3 2026)
- YouTube Short/video at launch: demo-first format. Beta tag in header
  + footer note. Signup sheet -> operator approval -> verification
  email -> verified = approved to create account. KEY INSIGHT: the
  email verification flow (owed since the security audit — closes the
  escrow enumeration gap) IS the beta whitelist for email-door users,
  because the invisible wallet has no address until first sign-in —
  whitelisting must gate the DOOR (escrow creation), not the address.
  Wallet-based signins: shared invite code in video description.
  Needs an outbound email sender (Resend/Postmark or SMTP) — .env cred.
- Build order: mega-commit -> email verification + beta gating -> beta
  tag + waitlist -> payment interim -> creator pages (public #/creator/
  <address>, names+taglines in creators.json, then later announcements/
  posts — Arweave-stored, never a global feed).
