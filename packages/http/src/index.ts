import { openDb, openUsers } from "./db.ts";
import { type Context, createQuery, type Key, keyText, type QueryOptions } from "./query.ts";
import { createQueue, type MutationOptions, writeOf } from "./queue.ts";

export type { HttpError } from "./errors.ts";
export type { Key, QueryOptions, QueryState } from "./query.ts";
export type { MutationOptions, Write } from "./queue.ts";

export type HttpOptions = {
  /** Names the local database. */
  name: string;
  /** Who is logged in, or null. Each user has a database of their own. */
  user: string | null;
  /** `omit` unless said otherwise. Anything else needs a user. */
  credentials?: RequestCredentials;
  /** 10 seconds unless said otherwise. */
  timeoutMs?: number;
  /** First wait of the write backoff, and the longest. */
  retryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
  /** For tests, or to wrap every request. */
  fetch?: (request: Request) => Promise<Response>;
  indexedDB?: IDBFactory;
  onError?: (error: unknown) => void;
};

type Active = ReturnType<typeof createQuery>;

type Message = { type: "clear" | "writes" } | { type: "invalidate"; prefixes: Key[] };

const startsWith = (key: Key, prefix: Key) =>
  prefix.length <= key.length &&
  prefix.every((part, i) => keyText([part]) === keyText([key[i] ?? null]));

export async function createHttp(options: HttpOptions) {
  const { name, user, onError = console.error } = options;

  const credentialsFor = (wanted = options.credentials ?? "omit") => {
    if (wanted !== "omit" && user === null)
      throw new Error("credentials need a user in createHttp");
    return wanted;
  };
  credentialsFor();

  const database = `pwduck-http:${JSON.stringify([name, user])}`;
  const factory = options.indexedDB ?? indexedDB;
  const db = await openDb(database, factory);
  const users = await openUsers(name, factory);
  // Whoever logs in last is who this browser holds the cookies of.
  if (user !== null) await users.set(user);
  const isCurrentUser = async () => user === null || (await users.get()) === user;
  // A new start gets an attempt right away, login included.
  await db.wake();
  await db.resume();

  const active = new Set<Active>();
  const listeners = new Set<() => void>();
  let epoch = 0;
  let closed = false;
  const channel = new BroadcastChannel(database);
  const post = (message: Message) => {
    if (!closed) channel.postMessage(message);
  };

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        onError(error);
      }
    }
  };

  const invalidate = (prefixes: Key[]) => {
    for (const query of active) {
      if (prefixes.some((prefix) => startsWith(query.key, prefix))) query.invalidate();
    }
  };

  let purging: ReturnType<typeof setTimeout> | undefined;
  /** Deletes what expired, and comes back when the next read does, watched or not. */
  const purge = async () => {
    const next = await db.purge();
    clearTimeout(purging);
    if (next === undefined || closed) return;
    purging = setTimeout(purgeLater, Math.min(2 ** 31 - 1, next - Date.now()));
  };
  const purgeLater = () => {
    purge().catch((error) => {
      if (!closed) onError(error);
    });
  };
  await purge();

  const send = {
    fetch: options.fetch ?? ((request: Request) => fetch(request)),
    timeoutMs: options.timeoutMs ?? 10_000,
    credentials: "omit" as const,
    user,
  };

  const queue = createQueue({
    db,
    lock: database,
    send,
    isCurrentUser,
    retryMs: options.retryMs ?? 1000,
    maxRetryMs: options.maxRetryMs ?? 60_000,
    random: options.random ?? Math.random,
    epoch: () => epoch,
    closed: () => closed,
    changed() {
      notify();
      post({ type: "writes" });
    },
    confirmed(prefixes) {
      invalidate(prefixes);
      post({ type: "invalidate", prefixes });
    },
    onError,
  });

  const wake = async (origin?: string) => {
    if (closed) return;
    if (await db.wake(origin)) queue.kick();
  };

  const context: Context = {
    db,
    send,
    epoch: () => epoch,
    closed: () => closed,
    reached: (origin) => void wake(origin).catch(onError),
    saved: purgeLater,
    isCurrentUser,
    onError,
  };

  const refresh = () => {
    // A timer does not run while the device sleeps.
    purgeLater();
    for (const query of active) query.handle.refetch();
    wake().then(queue.kick).catch(onError);
  };
  const visible = () => {
    if (globalThis.document.visibilityState === "visible") refresh();
  };
  globalThis.addEventListener?.("online", refresh);
  globalThis.document?.addEventListener("visibilitychange", visible);

  const forget = () => {
    epoch++;
    queue.stop();
    for (const query of active) query.reset();
  };
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === "clear") {
      forget();
      // This tab may have saved an answer after the other one erased the disk.
      db.clearReads().catch(onError);
    }
    if (data.type === "invalidate") return invalidate(data.prefixes);
    notify();
    queue.kick();
  };

  const open = () => {
    if (closed) throw new Error("this http client is closed");
  };

  return {
    query<T>(definition: QueryOptions<T>) {
      open();
      const credentials = credentialsFor(definition.credentials);
      const query: ReturnType<typeof createQuery<T>> = createQuery(
        context,
        definition,
        credentials,
        {
          add: () => active.add(query as unknown as Active),
          remove: () => active.delete(query as unknown as Active),
        },
      );
      return query.handle;
    },

    mutation<Args>(definition: MutationOptions<Args>) {
      open();
      return queue.register(definition, credentialsFor(definition.credentials));
    },

    /** Writes not confirmed yet and writes rejected, oldest first. */
    pending: async () => (await db.writes()).map(writeOf),

    /** Called after every change to the queue, made here or in another tab. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /** Drops one write, typically a rejected one the user has seen. */
    async dismiss(id: string) {
      await db.remove(id);
      notify();
      post({ type: "writes" });
      queue.kick();
    },

    /** Sends again after a login: a 401 pauses the writes until this is called. */
    async resume() {
      if (user !== null) await users.set(user);
      await db.resume();
      notify();
      queue.kick();
    },

    /**
     * Erases everything kept for this user, here and in the other tabs, and resolves with the
     * writes it dropped. Queries stay empty until something asks for them again.
     */
    async clear() {
      forget();
      // Both asked for now, so a read asked for meanwhile comes after and finds nothing.
      const [writes] = await Promise.all([db.clearWrites(), db.clearReads()]);
      const dropped = writes.map(writeOf);
      post({ type: "clear" });
      notify();
      return dropped;
    },

    close() {
      if (closed) return;
      closed = true;
      globalThis.removeEventListener?.("online", refresh);
      globalThis.document?.removeEventListener("visibilitychange", visible);
      queue.stop();
      clearTimeout(purging);
      for (const query of active) query.cancel();
      channel.close();
      db.close();
      users.close();
    },
  };
}

export type Http = Awaited<ReturnType<typeof createHttp>>;
