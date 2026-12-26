import type { Change, Entry, Json, ServerFrame } from "@pwduck/protocol";

export type Ack = Extract<ServerFrame, { type: "ack" }>;
export type LogEntry = { seq: number; changes: Change[] };

/**
 * One scope's data. Synchronous on purpose: both targets (Durable Object SQLite and node:sqlite)
 * are, which makes applying a command atomic and free of races.
 */
export interface Storage {
  /** All writes made by `work` commit together, or none does. */
  transaction<T>(work: () => T): T;
  get(key: string): Json | undefined;
  /** Entries whose key starts with `prefix`, in key order. */
  list(prefix: string): Entry[];
  write(change: Change): void;
  /** Seq of the newest log entry, 0 when empty. */
  seq(): number;
  append(entry: LogEntry): void;
  /** Log entries newer than `seq`, oldest first. */
  since(seq: number): LogEntry[];
  /** Drops log entries up to and including `seq`. */
  trim(seq: number): void;
  /** The ack already given to a command. */
  processed(commandId: string): Ack | undefined;
  remember(ack: Ack, clientId: string, at: number): void;
  /** Drops remembered commands older than `before`. */
  forget(before: number): void;
  /** Server only values (tickets, revocations). They never reach a client. */
  setPrivate(key: string, value: Json, expiresAt?: number): void;
  /** Undefined once expired. */
  getPrivate(key: string, now: number): Json | undefined;
  deletePrivate(key: string): void;
  purgePrivate(now: number): void;
}

export function memoryStorage(): Storage {
  // Values are kept as text so callers never share objects with the store.
  let entries = new Map<string, string>();
  let log: string[] = [];
  let inbox = new Map<string, { ack: Ack; at: number }>();
  let secrets = new Map<string, { value: Json; expiresAt: number }>();
  const parse = <T>(text: string) => JSON.parse(text) as T;
  const readLog = () => log.map((text) => parse<LogEntry>(text));

  return {
    transaction(work) {
      const before = {
        entries: new Map(entries),
        log: [...log],
        inbox: new Map(inbox),
        secrets: new Map(secrets),
      };
      try {
        return work();
      } catch (error) {
        ({ entries, log, inbox, secrets } = before);
        throw error;
      }
    },
    get(key) {
      const text = entries.get(key);
      return text === undefined ? undefined : parse<Json>(text);
    },
    list: (prefix) =>
      [...entries.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, value: parse<Json>(entries.get(key) as string) })),
    write(change) {
      if (change.op === "put") entries.set(change.key, JSON.stringify(change.value));
      else entries.delete(change.key);
    },
    seq: () => readLog().at(-1)?.seq ?? 0,
    append(entry) {
      log.push(JSON.stringify(entry));
    },
    since: (seq) => readLog().filter((entry) => entry.seq > seq),
    trim(seq) {
      log = log.filter((text) => parse<LogEntry>(text).seq > seq);
    },
    processed: (commandId) => inbox.get(commandId)?.ack,
    remember(ack, _clientId, at) {
      inbox.set(ack.id, { ack, at });
    },
    forget(before) {
      for (const [id, { at }] of inbox) if (at < before) inbox.delete(id);
    },
    setPrivate(key, value, expiresAt = Number.MAX_SAFE_INTEGER) {
      secrets.set(key, { value, expiresAt });
    },
    getPrivate(key, now) {
      const found = secrets.get(key);
      return found && found.expiresAt > now ? found.value : undefined;
    },
    deletePrivate(key) {
      secrets.delete(key);
    },
    purgePrivate(now) {
      for (const [key, { expiresAt }] of secrets) if (expiresAt <= now) secrets.delete(key);
    },
  };
}
