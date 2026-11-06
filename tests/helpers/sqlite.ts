import { createRequire } from "node:module";
import { SqliteAdapter } from "../../src/db/sqlite.js";

const require = createRequire(import.meta.url);

/** A real in-memory SQLite DB via Node's built-in node:sqlite (no native dependency). */
export function makeSqlite(): { adapter: SqliteAdapter; exec: (sql: string) => void } {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT);
    INSERT INTO users VALUES (1,'Alice','a@x.com','h1'),(2,'Bob','b@x.com','h2');
    CREATE TABLE secrets (id INTEGER PRIMARY KEY);
  `);
  return { adapter: new SqliteAdapter(db), exec: (s: string) => db.exec(s) };
}
