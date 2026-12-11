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
  // Round 11 polish (external audit of de685a1): refuse BEFORE BEGIN — an
  // async fn has already executed past its first await in autocommit by the
  // time any thenable is inspectable, so the old post-hoc guard saw a
  // partially-autocommitted write set, ROLLBACK'd (masking the real error in
  // "no transaction is active"), and the row after the await stayed written.
  if (fn.constructor.name === "AsyncFunction") {
    throw new TypeError("tx() fn must be sync — an async fn runs past its first await in autocommit before any guard can fire");
  }
  db.exec("BEGIN");
  try {
    const out = fn();
    // Kept for sync fns that RETURN a promise: a thenable means we cannot
    // know when the writes settle — refuse rather than half-commit.
    if (out && typeof out.then === "function") {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw new TypeError("tx() fn must be sync — returning a promise defers the writes past COMMIT");
    }
    db.exec("COMMIT");
    return out;
  }
  catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
};
