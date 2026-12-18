// One-shot live repair for the creators.json ingestion bug: removes the
// "[object object]" phantom profile and restores the real byline rows the
// allowlist carried. Step-isolated so any failure names its statement.
// Timestamps are EPOCH-MS INTEGERS (schema round 11: STRICT tables reject
// ISO strings in the *_at columns).
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("/data/frehold.db");
const NOW = Date.now();
const before = db.prepare("SELECT address, pen_name, bio FROM profiles").all();
console.log("BEFORE:", JSON.stringify(before));

try {
  db.exec("DELETE FROM profiles WHERE address = '[object object]'");
  console.log("DELETE phantom: OK");
} catch (e) {
  console.log("DELETE phantom FAILED:", e.message, e.errcode ?? "");
}

const creators = [
  { address: "0x91bfe5b4f37b0e4084b1911d192e0d94b8f43cd6", name: "C.L. Wolfe", tagline: "Creator of Frehold and Author of the Mae'Valier Saga" },
  { address: "0x5cbdd86a2fa8dc4bddd8a8f69dba48572eec07fb", name: null, tagline: null },
];
for (const c of creators) {
  try {
    db.prepare(`UPDATE profiles SET pen_name=?, bio=?, updated_at=? WHERE address=?`)
      .run(c.name, c.tagline, NOW, c.address.toLowerCase());
    console.log("UPDATE", c.address, "OK");
  } catch (e) {
    console.log("UPDATE", c.address, "FAILED:", e.message, e.errcode ?? "");
  }
}
console.log("AFTER:", JSON.stringify(db.prepare("SELECT address, pen_name, bio FROM profiles").all()));
db.close();
