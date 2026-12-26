import type { Json } from "@pwduck/protocol";
import type { Ack, Storage } from "./storage.ts";

export type SqlValue = string | number;

/** The little of a SQLite driver that the storage needs. */
export interface SqlDatabase {
  all(sql: string, ...params: SqlValue[]): Record<string, unknown>[];
  transaction<T>(work: () => T): T;
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, changes TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS processed_commands (command_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, result TEXT NOT NULL, processed_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS processed_commands_at ON processed_commands (processed_at)",
  "CREATE TABLE IF NOT EXISTS private (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL)",
];

export function sqlStorage(db: SqlDatabase): Storage {
  for (const statement of SCHEMA) db.all(statement);
  const parse = <T>(text: unknown) => JSON.parse(text as string) as T;

  return {
    transaction: (work) => db.transaction(work),
    get(key) {
      const [row] = db.all("SELECT value FROM entries WHERE key = ?", key);
      return row && parse<Json>(row.value);
    },
    list: (prefix) =>
      db
        .all(
          "SELECT key, value FROM entries WHERE key >= ? AND key < ? ORDER BY key",
          prefix,
          `${prefix}\u{10ffff}`,
        )
        .map((row) => ({ key: row.key as string, value: parse<Json>(row.value) })),
    write(change) {
      if (change.op === "del") db.all("DELETE FROM entries WHERE key = ?", change.key);
      else {
        db.all(
          "INSERT OR REPLACE INTO entries (key, value) VALUES (?, ?)",
          change.key,
          JSON.stringify(change.value),
        );
      }
    },
    seq: () => (db.all("SELECT MAX(seq) AS seq FROM changes")[0]?.seq as number | null) ?? 0,
    append(entry) {
      db.all(
        "INSERT INTO changes (seq, changes) VALUES (?, ?)",
        entry.seq,
        JSON.stringify(entry.changes),
      );
    },
    since: (seq) =>
      db
        .all("SELECT seq, changes FROM changes WHERE seq > ? ORDER BY seq", seq)
        .map((row) => ({ seq: row.seq as number, changes: parse(row.changes) })),
    trim(seq) {
      db.all("DELETE FROM changes WHERE seq <= ?", seq);
    },
    processed(commandId) {
      const [row] = db.all("SELECT result FROM processed_commands WHERE command_id = ?", commandId);
      return row && parse<Ack>(row.result);
    },
    remember(ack, clientId, at) {
      db.all(
        "INSERT OR REPLACE INTO processed_commands VALUES (?, ?, ?, ?)",
        ack.id,
        clientId,
        JSON.stringify(ack),
        at,
      );
    },
    forget(before) {
      db.all("DELETE FROM processed_commands WHERE processed_at < ?", before);
    },
    setPrivate(key, value, expiresAt = Number.MAX_SAFE_INTEGER) {
      db.all(
        "INSERT OR REPLACE INTO private VALUES (?, ?, ?)",
        key,
        JSON.stringify(value),
        expiresAt,
      );
    },
    getPrivate(key, now) {
      const [row] = db.all("SELECT value FROM private WHERE key = ? AND expires_at > ?", key, now);
      return row && parse<Json>(row.value);
    },
    deletePrivate(key) {
      db.all("DELETE FROM private WHERE key = ?", key);
    },
    purgePrivate(now) {
      db.all("DELETE FROM private WHERE expires_at <= ?", now);
    },
  };
}
