// Connection factory — node:sqlite, per-connection pragmas (audit round 5/6
// contract): WAL persists in the DB file; foreign_keys + busy_timeout do NOT,
// so they are set on EVERY open. Prepared statements only — never string-
// built SQL (lint rule for the cutover).
import { DatabaseSync } from "node:sqlite";
import { resolve as resolvePath } from "node:path";
import { readFileSync } from "node:fs";

export const DATA_ROOT =
  resolvePath(process.env.FREHOLD_DATA_DIR ?? new URL("../data/", import.meta.url).pathname);

export function openDb(path = resolvePath(DATA_ROOT, "frehold.db")) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

export function initSchema(db) {
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
}

export const tx = (db, fn) => {
  db.exec("BEGIN");
  try {
    const out = fn();
    // Round 11 guard (external audit): node:sqlite is synchronous, so an
    // async fn here would COMMIT before its awaits finish — half a
    // transaction, silently. Reject the shape outright.
    if (out && typeof out.then === "function") {
      db.exec("ROLLBACK");
      throw new TypeError("tx() fn must be sync — a promise would COMMIT before the awaits finish");
    }
    db.exec("COMMIT");
    return out;
  }
  catch (e) { db.exec("ROLLBACK"); throw e; }
};
