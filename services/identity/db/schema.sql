-- Frehold v5 data layer — better-sqlite3 (STRICT, WAL)
-- Schema incorporating external audit round 5 in full:
--   txid UNIQUE (one on-chain payment unlocks exactly one cart)
--   deliveries.ref nullable + source split (purchase vs edition_claim)
--   intent_titles.price_units snapshot (repricing must not rewrite history)
--   per-connection pragmas (WAL persists; busy_timeout/foreign_keys do not)
--   hashed beta codes (never stored plaintext)
--   STRICT tables, lowercase-address CHECK, hot-path indexes
-- Round 11 (external audit of e6001b1): ONE time format — epoch-ms INTEGER
--   everywhere (edition_published_at + dmca times converted at ingest by
--   migrate, NaN aborts); dmca_notices.creator paper-trail column (strikes
--   derive from notice ROWS going forward); path-traversal guards on the
--   editions FS pointers; titles state ties; json_valid on tracks_json.
-- Migration contract: db/migrate.mjs verifies counts + checksums against the
-- JSON stores before flipping DB_MODE; JSON stays on disk read-only as fallback.

-- BEHAVIORAL CONTRACTS (audit round 6):
-- 1. LEGACY-vs-MODERN PIN ROTATION is decided SERVER-SIDE inside the rotation
--    POST only (verifier NULL → email-code path; verifier present → check it).
--    GET must never reveal whether an account has a verifier (account info
--    leak). Same response shape for both paths.
-- 2. The migration script imports starter titles from data/titles/, computes
--    sha256 + bytes from the FS copies, asserts they match the editions rows
--    it inserts, skips what's already there (safe to re-run), and leaves the
--    FS copies in place as canonical backups.
-- 3. accounts.library_keypair_hint was considered and DROPPED before creation:
--    the buyer library keypair is already sealed inside the PIN-encrypted
--    escrow blob; a standalone column would let anyone holding the DB recover
--    libraries without the PIN. The blob is the only carrier. Do not re-add
--    this column without re-opening that audit question.
-- 4. Per-connection pragmas (busy_timeout, foreign_keys) set in db/open.ts on
--    EVERY open; WAL persists in the file.

PRAGMA journal_mode = WAL;  -- persists in the DB file; set once per file

-- ── accounts & access ────────────────────────────────────────────
CREATE TABLE accounts (
  id                INTEGER PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE COLLATE NOCASE,  -- normalization on
    -- write AND the constraint: NOCASE only folds ASCII, the app covers the
    -- rest; the constraint catches whatever slips past the app.
  blob              TEXT NOT NULL,          -- encrypted wallet (ciphertext only)
  check_string      TEXT NOT NULL,
  pin_verifier_hash TEXT,                   -- nullable: pre-round-4 rows
  pin_salt          TEXT,
  key_rand          TEXT,
               -- round 13 (Library-Key-v2 design note §2.4): per-account server
               -- random mixed into HKDF so a harvested signature alone derives
               -- nothing. NULLABLE: assigned at first v2 login (PIN gate).
               -- IMMUTABILITY: rotating this destroys every v2-wrapped key the
               -- account owns — same "never swept, never rotated" discipline
               -- as the escrow blob itself. Enforced by code policy (writer
               -- refuses UPDATE on this column), documented here for the
               -- auditor: there is deliberately no migration story for it.
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE beta_emails (
  email       TEXT PRIMARY KEY COLLATE NOCASE,
  code_hash   TEXT,            -- scrypt(code, code_salt) — never the code
  code_salt   TEXT,
  code_ts     INTEGER,
  tries       INTEGER NOT NULL DEFAULT 0,
  verified_at INTEGER          -- NULL = still pending
) STRICT;

CREATE TABLE beta_signups (
  email      TEXT PRIMARY KEY COLLATE NOCASE,
  name       TEXT,                         -- live "penName"
  role       TEXT CHECK (role IS NULL OR role IN ('buyer','creator','both')),
             -- round 14: the ops-dashboard invite pipeline. beta.json carried
             -- signups as a {email:{penName,role,ts,status,referredBy}} map
             -- with no table home — dropping them (the round-10 note) would
             -- have broken the apply-for-beta flow at cutover. Re-created here
             -- against the REAL prod shape (snapshot-verified).
  status     TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','approved','denied')),
             -- invite workflow state; ops approve/deny drives it
  referred_by TEXT,
             -- prod carries referredBy on some rows — preserved, not dropped
  created_at INTEGER NOT NULL
) STRICT;

-- Fixed-window limiter. Cleanup: DELETE WHERE window_start + window_ms < now.
CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,           -- 'ip:1.2.3.4' | 'em:user@x'
  window_ms    INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
) STRICT;

-- ── creators & works ────────────────────────────────────────────
CREATE TABLE profiles (
  address    TEXT PRIMARY KEY CHECK (address = lower(address)),
  pen_name   TEXT,
  bio        TEXT,
  links_json TEXT CHECK (links_json IS NULL OR json_valid(links_json)),
             -- round 13: creator-page links (Velora, YouTube, Twitch, Patreon,
             -- Ko-fi, website + custom slots) as a JSON array of {type,url}.
             -- PROFILE DATA, deliberately NOT on Arweave (editable, revocable).
             -- Validation (fixed type set, https-only, domain whitelist,
             -- shortener block) lives in the route, not SQL — the CHECK only
             -- guarantees the shape parses.
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;


CREATE TABLE usernames (
  address    TEXT PRIMARY KEY CHECK (address = lower(address)),
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE
               -- UNIQUE name: one display name per account AND one account
               -- per display name — squatting/impersonation guard at the
               -- schema layer, not convention.
             CHECK (length(trim(name)) >= 1 AND length(name) <= 60),
  role       TEXT CHECK (role IN ('buyer','creator','both')),
             -- onboarding choice (round 12); informational for invite balancing
  claimed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
             -- first-write-wins by PK: a second claim on the same address is
             -- the 409 path; renames are a support action during beta.
) STRICT;

CREATE TABLE titles (
  title_id        TEXT PRIMARY KEY CHECK (title_id NOT LIKE '%/%'),
               -- round 12 (small #3): an id with a path separator needs no
               -- dot-dot to escape the data dir — ban it at the schema
  creator         TEXT NOT NULL REFERENCES profiles(address),
  medium          TEXT NOT NULL,            -- free-form: medium set evolves
  name            TEXT NOT NULL,
  blurb           TEXT,
  price_units     INTEGER NOT NULL CHECK (price_units >= 0),  -- USDC 6 dec
  current_edition INTEGER NOT NULL DEFAULT 1 CHECK (current_edition >= 1),
  -- round 10 (recon of live catalog shape): the purchase path reads these from
  -- the catalog at runtime; the DB must own them or the route cutover would
  -- keep catalog.json alive as a shadow ledger.
  payout_address     TEXT NOT NULL CHECK (payout_address = lower(payout_address)),
  resale_royalty_pct INTEGER NOT NULL DEFAULT 0
                      CHECK (resale_royalty_pct BETWEEN 0 AND 100),
  cover_url       TEXT,
  tracks_json     TEXT CHECK (tracks_json IS NULL OR json_valid(tracks_json)),
                                             -- round 11: garbage JSON fails at
                                             -- INSERT, not at render. music track list
  arweave_tx      TEXT,
                 -- base64url Arweave id — case-sensitive, deliberately NOT
                 -- case-CHECKed (same exemption as editions.txid)
  storage_mode    TEXT CHECK (storage_mode IN ('local','arweave')),
                -- round 11 state tie: an arweave-mode title with no tx id
                -- can't be served — the table-level CHECK below enforces it
  edition_note    TEXT,                     -- live: editionNote (changelog)
  published_at      INTEGER,               -- round 14: TRUE publish signal for the
                                            -- "new from creators you follow" shelf. Written ONLY
                                            -- by the upload endpoint; edit paths never touch it.
                                            -- 0/NULL = legacy title, never shelf-eligible
  edition_published_at INTEGER,            -- round 11: epoch-ms (was ISO TEXT) —
                                            -- one time format DB-wide; migrate
                                            -- converts via Date.parse, NaN aborts
  delisted_at     INTEGER,                  -- NULL = live
  delist_reason   TEXT,                      -- round 10: live catalog carries
                                             -- delistReason ("dmca" etc.) —
                                             -- the ops dashboard reads it
  edit_allowance    INTEGER NOT NULL DEFAULT 3
                      CHECK (edit_allowance >= 0),
               -- round 13: covered-edits cap (3 free per work during beta;
               -- decremented on new-edition publish, floor 0 — further edits
               -- then bill at the normal storage rate). Backdated: existing
               -- titles start at 3.
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  -- round 11: table-level CHECKs come AFTER all column definitions (SQLite
  -- rejects constraints interleaved with columns — that is the syntax error
  -- that bit the first round-11 attempt)
  CHECK (delist_reason IS NULL OR delisted_at IS NOT NULL),
               -- a reason with no delist moment is a lie about the storefront
  CHECK (storage_mode IS NOT 'arweave' OR (arweave_tx IS NOT NULL AND arweave_tx <> ''))
               -- state tie: an arweave-mode title with no tx id can't be served
               -- (round 12 small #1: empty-string txid also fails — the
               -- catalog's empty-slot backfill wrote '' not NULL)
) STRICT;

CREATE TABLE editions (                     -- ciphertext itself stays on FS/Arweave
  title_id     TEXT NOT NULL REFERENCES titles(title_id),
  n            INTEGER NOT NULL,
  txid         TEXT,
               -- nullable: local-storage editions carry no Arweave id.
               -- deliberately NO case CHECK: Arweave txids are base64url and
               -- CASE-SENSITIVE — lowercasing corrupts the pointer (round 9)
  sha256       TEXT NOT NULL
                 CHECK (sha256 = lower(sha256) AND length(sha256) = 64),
               -- round 9: hex sha256 only — lowercase, exactly 64 chars
  bytes        INTEGER,
               -- round 10: nullable — vaults record no plaintext size; left
               -- absent rather than approximated (don't store a guess)
  note         TEXT,
  published_at INTEGER NOT NULL,
  envelope_path TEXT NOT NULL,               -- round 10: FS pointer the server
  vault_path    TEXT NOT NULL,               -- actually serves from; the FS
                                             -- copies remain canonical backups
               -- round 11: these are served FROM — a bad row must never point
               -- outside the data dir. No leading slash, no '..'
               CHECK (envelope_path NOT LIKE '/%' AND envelope_path NOT LIKE '%..%'
                  AND vault_path NOT LIKE '/%' AND vault_path NOT LIKE '%..%'),
  UNIQUE (title_id, n)
) STRICT;

-- ── money path (atomic flip lives in ONE transaction: status=paid +
--    deliveries INSERT — both land or neither does) ────────────────
CREATE TABLE intents (
  ref                  TEXT PRIMARY KEY,   -- paymentRef; PK = no replays, ever
  buyer                TEXT NOT NULL CHECK (buyer = lower(buyer)),
                                            -- round 7: mixed-case would fragment
                                            -- the delivery library across variants
  chain_id             INTEGER NOT NULL,
  usdc                 TEXT NOT NULL,
  medium               TEXT NOT NULL CHECK (medium IN ('direct','card','gasless')),
  status               TEXT NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending','paid','expired')),
  txid                 TEXT UNIQUE        -- round 5: one tx can unlock ONE cart
                         CHECK (txid = lower(txid)),
                       -- round 7: hex hashes arrive in either case; UNIQUE alone
                       -- treats 0xAB... and 0xab... as different payments.
                       -- (SQLite UNIQUE permits multiple NULLs → pendings fine)
  paid_units           INTEGER,
  collection_id        TEXT,
  bundle_pct           INTEGER,
  creator_payout       TEXT NOT NULL CHECK (creator_payout = lower(creator_payout)),
  fee_destination      TEXT NOT NULL CHECK (fee_destination = lower(fee_destination)),
  fee_bps              INTEGER NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
  creator_amount_units INTEGER NOT NULL CHECK (creator_amount_units >= 0),
  fee_amount_units     INTEGER NOT NULL CHECK (fee_amount_units >= 0),
               -- round 12 (audit #1b): fee carve-out settlement is MANUAL
               -- until the payment-contract era — land the recorded totals now
               -- (legacy intents carried creatorAmountUnits/feeAmountUnits but
               -- they had no column), rather than re-deriving them later.
               -- Together with intent_titles.creator_units they must sum to
               -- total_units (0%-fee rows: creator = total, fee = 0).
  total_units          INTEGER NOT NULL CHECK (total_units > 0),
                       -- round 7: sanity CHECKs catch a bad deploy before it
                       -- reaches a payout, not after
  price_usd_listed     INTEGER CHECK (price_usd_listed >= 0),
  eu_consent_version   TEXT,                -- CRD art. 16(m) waiver evidence
  eu_consent_at        INTEGER,
  created_at           INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  paid_at              INTEGER,
                 -- round 7: a row cannot be "paid" with no payment behind it
  CHECK (status <> 'paid' OR (txid IS NOT NULL AND paid_at IS NOT NULL
                              AND paid_units >= total_units)),
                 -- round 9: no partial payments — a 1-unit transfer must not
                 -- mark a 10.5M-unit cart paid (auditor: "if partials aren't
                 -- a thing, make it >= total_units"; they are not)
  CHECK ((eu_consent_version IS NULL) = (eu_consent_at IS NULL)),
                 -- round 9: waiver evidence is whole or absent, never half —
                 -- a version with no timestamp (or vice versa) is unusable
                 -- as CRD art. 16(m) proof
  CHECK (expires_at > created_at)
) STRICT;

CREATE TABLE intent_titles (
  ref          TEXT NOT NULL REFERENCES intents(ref),
  title_id     TEXT NOT NULL REFERENCES titles(title_id),
  creator_units INTEGER NOT NULL CHECK (creator_units >= 0),
               -- round 12 (audit #1): renamed from price_units, which mixed
               -- meanings — recorded perTitle data is the creator's NET share
               -- (post bundle-discount, post fee; server.ts splitFor/pro-rata),
               -- the legacy fallback was GROSS current list price, which is
               -- the repricing rewrite this column forbids. Semantics now ONE:
               -- creator NET units at purchase time. Migrator fallback derives
               -- from the intent's OWN totals, never from today's catalog.
  PRIMARY KEY (ref, title_id)
) STRICT;

-- THE single entitlement ledger. Client library-sync RESTORE reads from this;
-- only the server ever writes it.
CREATE TABLE deliveries (
  ref        TEXT REFERENCES intents(ref), -- nullable: edition_claim rows
                                            -- point at the ORIGINAL purchase
                                            -- when known, else NULL
  source     TEXT NOT NULL CHECK (source IN ('purchase','edition_claim')),
  title_id   TEXT NOT NULL REFERENCES titles(title_id),
  buyer      TEXT NOT NULL CHECK (buyer = lower(buyer)),
             -- round 7: THE BIG ONE — UNIQUE(title_id,buyer,edition) treats
             -- 0xAbC... and 0xabc... as two buyers: double-claims and split
             -- libraries. Case-folding at the storage layer closes it.
  edition    INTEGER NOT NULL DEFAULT 1 CHECK (edition >= 1),
  wrapped_at INTEGER NOT NULL,
  CHECK (source = 'edition_claim' OR ref IS NOT NULL),
             -- round 7: a purchase row always points at its intent
  UNIQUE (title_id, buyer, edition)        -- free-claim of owned editions is
) STRICT;                                   -- idempotent, races are impossible

-- ── social & ops ─────────────────────────────────────────────────
CREATE TABLE follows (
  follower    TEXT NOT NULL CHECK (follower = lower(follower)),
  label       TEXT,                          -- round 10: follower's nickname
                                             -- for the creator (live store)
             -- round 8: commit aaa7efc claimed this but it never landed — the
             -- narration-vs-artifact divergence the audits keep catching.
             -- Without it, 0xAbC... and 0xabc... follow the same creator twice.
  creator     TEXT NOT NULL REFERENCES profiles(address),
  followed_at INTEGER NOT NULL,
  PRIMARY KEY (follower, creator)
) STRICT;

CREATE TABLE dmca_notices (
  id                TEXT PRIMARY KEY,        -- live ids: "dmca-" + base36 ts
  title_id          TEXT REFERENCES titles(title_id),
  creator           TEXT REFERENCES profiles(address),
                                            -- round 11: paper trail. new
                                            -- strikes are DERIVED from real
                                            -- notice rows; the legacy counter
                                            -- in strikes is imported as-is
                                            -- (history), but every NEW notice
                                            -- records whose work it hit
  complainant_email TEXT,                    -- round 10: nullable — the live
                                            -- store carries complainantEmail
                                            -- and a notice can be text-only
  notice_text       TEXT NOT NULL,
  received_at       INTEGER NOT NULL,        -- round 11: ONE time format DB-wide
                                            -- (epoch ms). "is the counter window
                                            -- over?" must be integer math, never
                                            -- a same-format string compare
  counter_deadline  INTEGER,                 -- epoch ms ("counterWindowEnds")
  action            TEXT NOT NULL DEFAULT 'delisted'
                      CHECK (action IN ('delisted','restored'))
) STRICT;

CREATE TABLE strikes (
  creator   TEXT NOT NULL REFERENCES profiles(address),
  count     INTEGER NOT NULL CHECK (count >= 1),  -- round 10: the live store
                                            -- keeps a plain per-creator counter
                                            -- (strikes: {creator: n}) with no
                                            -- notice linkage; a notice-linked
                                            -- table could not represent it.
                                            -- Going forward the counter
                                            -- increments per valid notice
                                            -- (dmca_notices.creator, round 11).
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (creator)
               -- round 11: landed at last — round 10 specced it and the commit
               -- message claimed it, but the constraint never reached the file
               -- (narration-vs-artifact divergence caught in the round-11
               -- reconciliation; the migrator SELECT-guarded meanwhile)
) STRICT;

CREATE TABLE feedback (
  id         TEXT PRIMARY KEY,               -- live ids: "fb-" + base36
  kind       TEXT,
  body       TEXT NOT NULL,                  -- live "text", <=2000 chars
  from_addr  TEXT CHECK (from_addr IS NULL OR from_addr = lower(from_addr)),
  status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','resolved','dismissed')),
  key        TEXT,                           -- throttle grouping key
  created_at INTEGER NOT NULL
) STRICT;

-- ── round 13: publish verification & storage subsidy ─────────────
CREATE TABLE publish_jobs (
  publish_id   TEXT PRIMARY KEY,
               -- idempotency: one id per attempted publish; a retried submit
               -- with the same id can never double-charge or double-upload
  creator      TEXT NOT NULL REFERENCES profiles(address),
  title_id     TEXT NOT NULL REFERENCES titles(title_id),
  edition_n    INTEGER NOT NULL CHECK (edition_n >= 1),
  status       TEXT NOT NULL DEFAULT 'uploading'
                 CHECK (status IN ('uploading','submitted','confirmed','failed')),
               -- "Published" shows ONLY at confirmed — the catalog row goes
               -- live when the tx confirms and bytes hash-match on fetch-back
  bytes        INTEGER NOT NULL CHECK (bytes >= 0),
  quote_micros INTEGER NOT NULL CHECK (quote_micros >= 0),
               -- storage cost shown before confirm; µUSDC (6 dec, unit-consistent)
  quote_expires_at INTEGER NOT NULL,
               -- quote locked 15 min from issuance
  bundler_receipt TEXT,
               -- saved Turbo receipt (dataItem id + signature) for dispute/refund
  covered_micros INTEGER CHECK (covered_micros IS NULL OR covered_micros >= 0),
               -- what Frehold actually paid for THIS publish — the subsidy
               -- meter. Monthly cap = SUM(covered_micros) WHERE creator AND
               -- month; rate limit = COUNT(*) over trailing 24h. No extra
               -- ledger needed (auditor: replaces the one-credit plan).
  content_sha256 TEXT,
               -- expected hash of the fetched-back bytes — the verification
               -- proof AND duplicate detection both key on this. Indexed.
  text_sha256   TEXT,
               -- hash of the extracted text (books/MD) for dedup across formats
  last_error    TEXT,
               -- plain-language failure cause for the "not published, nothing
               -- charged, file saved" message, and for debugging stuck jobs
  tx_id        TEXT,
               -- the Arweave/Turbo data-item id as a real column (the receipt
               -- blob keeps the full signature bundle for disputes)
  confirmed_at INTEGER,
               -- when fetch-back + hash-match completed
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
               -- backoff schedule; the background sweep walks this
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_publish_jobs_confirmed
  ON publish_jobs(title_id, edition_n) WHERE status='confirmed';
               -- an edition can be CONFIRMED at most once; retries after a
               -- confirm become idempotent no-ops, double-confirms abort

CREATE INDEX idx_publish_jobs_sha ON publish_jobs(content_sha256);
CREATE INDEX idx_publish_jobs_creator_time ON publish_jobs(creator, created_at);
               -- the subsidy queries: monthly cap = SUM(covered_micros) WHERE
               -- creator AND month; rate limit = COUNT(*) over trailing 24h
               -- duplicate detection: same content hash across creators is
               -- piracy/plagiarism signal, same creator is accidental re-upload

CREATE INDEX idx_publish_jobs_stuck ON publish_jobs(status, next_retry_at);
               -- the background sweep: anything in 'submitted' past its
               -- next_retry_at, or 'uploading' past a stall window

-- round-13 audit: key_rand immutability ENFORCED, not just documented —
-- a stray UPDATE can't silently destroy a user's library keys.
CREATE TRIGGER key_rand_immutable
BEFORE UPDATE OF key_rand ON accounts
WHEN OLD.key_rand IS NOT NULL AND NEW.key_rand IS NOT OLD.key_rand
BEGIN SELECT RAISE(ABORT, 'key_rand is immutable'); END;



-- ── hot-path indexes (audit round 5) ─────────────────────────────
CREATE INDEX idx_intents_buyer   ON intents(buyer);
CREATE INDEX idx_intents_status   ON intents(status);   -- expiry sweeps
CREATE INDEX idx_deliveries_buyer ON deliveries(buyer);
CREATE INDEX idx_titles_creator   ON titles(creator);
CREATE INDEX idx_follows_creator   ON follows(creator);
