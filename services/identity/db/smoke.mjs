// Schema smoke test — node:sqlite (built-in; flagless on Node 24). Runs on an
// in-memory DB, so it is safe to re-run and WAL is irrelevant for constraint
// checks. mustThrow requires the expected error text so a test can never pass
// by failing somewhere else (audit round 8).
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys = ON;");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));

const ins = {
  profile: db.prepare("INSERT INTO profiles (address, pen_name, created_at, updated_at) VALUES (?,?,?,?)"),
  title: db.prepare("INSERT INTO titles (title_id, creator, medium, name, price_units, created_at, updated_at) VALUES (?,?,?,?,?,?,?)"),
  intent: db.prepare("INSERT INTO intents (ref, buyer, chain_id, usdc, medium, creator_payout, fee_destination, fee_bps, total_units, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"),
  it: db.prepare("INSERT INTO intent_titles (ref, title_id, price_units) VALUES (?,?,?)"),
  del: db.prepare("INSERT INTO deliveries (ref, source, title_id, buyer, edition, wrapped_at) VALUES (?,?,?,?,?,?)"),
};
ins.profile.run("0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", "Caiden", Date.now(), Date.now());
ins.title.run("t1", "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", "book", "Test", 10000000, Date.now(), Date.now());
ins.intent.run("ref1", "0xabc", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 10500000, Date.now(), Date.now() + 6e5);
ins.it.run("ref1", "t1", 10000000);
ins.del.run("ref1", "purchase", "t1", "0xabc", 1, Date.now());

const mustThrow = (label, expect, fn) => {
  try { fn(); }
  catch (e) {
    if (String(e.message).match(expect)) { console.log("enforced:", label); return; }
    console.error("WRONG FAILURE for", label, "- expected", expect, "got:", e.message);
    process.exit(1);
  }
  console.error("CONSTRAINT NOT ENFORCED:", label); process.exit(1);
};

ins.intent.run("ref2", "0xdef", 137, "0xusdc", "card", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
db.prepare("UPDATE intents SET txid=? WHERE ref=?").run("0xtx", "ref1");
mustThrow("txid UNIQUE (one on-chain payment unlocks one cart)", /UNIQUE constraint failed/,
  () => db.prepare("UPDATE intents SET txid=? WHERE ref=?").run("0xtx", "ref2"));

ins.del.run(null, "edition_claim", "t1", "0xabc", 2, Date.now());
console.log("insert OK: nullable ref + source=edition_claim");

mustThrow("delivery UNIQUE (title,buyer,edition) — free-claim idempotent", /UNIQUE constraint failed/,
  () => ins.del.run(null, "edition_claim", "t1", "0xabc", 2, Date.now()));
mustThrow("profiles lowercase CHECK", /CHECK constraint failed/,
  () => ins.profile.run("0xABCDEF", "X", Date.now(), Date.now()));
mustThrow("intents.status CHECK", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET status='paidd' WHERE ref='ref1'").run());
ins.intent.run("ref3", "0xgh", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
mustThrow("intents.medium CHECK", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET medium='paypal' WHERE ref='ref3'").run());

// STRICT: numeric-looking text into INTEGER is converted per SQLite spec
// (documented STRICT exception); NON-numeric text must be refused.
ins.title.run("t2", "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", "book", "T2", "10000000", Date.now(), Date.now());
const t2 = db.prepare("SELECT typeof(price_units) ty, price_units FROM titles WHERE title_id='t2'").get();
if (String(t2.ty) !== "integer") { console.error("STRICT convert failed:", t2); process.exit(1); }
console.log("convert OK: numeric text -> INTEGER under STRICT");
mustThrow("STRICT typing rejects non-numeric text in INTEGER", /cannot store .* in INTEGER/,
  () => ins.title.run("t3", "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", "book", "T3", "free?", Date.now(), Date.now()));


// ── round 7: case ties, state ties, money sanity ──────────────────
ins.intent.run("refMC", "0xabc", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
ins.intent.run("refMC2", "0xzzz", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
ins.intent.run("refMC3", "0xqqq", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
ins.intent.run("refFee", "0xaaa", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
ins.intent.run("refZero", "0xbbb", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
mustThrow("round 7: intents.buyer mixed-case rejected", /CHECK constraint failed/,
  () => ins.intent.run("refMCx", "0xAbC", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5));
mustThrow("round 7: deliveries.buyer mixed-case rejected (library split vector)", /CHECK constraint failed/,
  () => ins.del.run(null, "edition_claim", "t1", "0xAbC", 9, Date.now()));
mustThrow("round 7: txid mixed-case rejected", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET txid=? WHERE ref=?").run("0xAbCdEf", "refMC2"));
mustThrow("round 7: 'paid' with no txid/paid_at/paid_units rejected", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET status='paid' WHERE ref=?").run("refMC3"));
mustThrow("round 7: purchase delivery with NULL ref rejected", /CHECK constraint failed/,
  () => ins.del.run(null, "purchase", "t1", "0xabc", 9, Date.now()));
mustThrow("round 7: negative title price rejected", /CHECK constraint failed/,
  () => ins.title.run("tNeg", "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", "book", "Neg", -1, Date.now(), Date.now()));
mustThrow("round 7: fee_bps out of range rejected", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET fee_bps=? WHERE ref=?").run(20000, "refFee"));
mustThrow("round 7: total_units <= 0 rejected", /CHECK constraint failed/,
  () => db.prepare("UPDATE intents SET total_units=? WHERE ref=?").run(0, "refZero"));
// round 8: follows.follower — never landed in aaa7efc despite the commit message
mustThrow("round 8: follows.follower mixed-case rejected", /CHECK constraint failed/,
  () => db.prepare("INSERT INTO follows (follower, creator, followed_at) VALUES (?,?,?)")
    .run("0xAbC", "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", Date.now()));
// positive control: a fully-paid intent satisfies the tie
ins.intent.run("refPaid", "0xccc", 137, "0xusdc", "direct", "0xpay", "0xfee", 500, 100, Date.now(), Date.now() + 6e5);
db.prepare("UPDATE intents SET status=?, txid=?, paid_at=?, paid_units=? WHERE ref=?")
  .run("paid", "0xtx2", Date.now(), 100, "refPaid");
console.log("insert OK: fully-evidenced paid intent accepted");

console.log("ALL SCHEMA ASSERTIONS PASS (rounds 1-8)");
db.close();
