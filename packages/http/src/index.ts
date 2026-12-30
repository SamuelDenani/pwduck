import { openDb } from "./db.ts";
import { type Context, createQuery, type QueryOptions } from "./query.ts";

export type { HttpError } from "./errors.ts";
export type { Key, QueryOptions, QueryState } from "./query.ts";

export type HttpOptions = {
  /** Names the local database. */
  name: string;
  /** Who is logged in, or null. Each user has a database of their own. */
  user: string | null;
  /** `omit` unless said otherwise. Anything else needs a user. */
  credentials?: RequestCredentials;
  /** 10 seconds unless said otherwise. */
  timeoutMs?: number;
  /** For tests, or to wrap every request. */
  fetch?: (request: Request) => Promise<Response>;
  indexedDB?: IDBFactory;
  onError?: (error: unknown) => void;
};

type Active = ReturnType<typeof createQuery>;

export async function createHttp(options: HttpOptions) {
  const { name, user, onError = console.error } = options;

  const credentialsFor = (wanted = options.credentials ?? "omit") => {
    if (wanted !== "omit" && user === null)
      throw new Error("credentials need a user in createHttp");
    return wanted;
  };
  credentialsFor();

  const database = `pwduck-http:${JSON.stringify([name, user])}`;
  const db = await openDb(database, options.indexedDB ?? indexedDB);
  await db.purge();

  const active = new Set<Active>();
  let epoch = 0;
  let closed = false;

  const context: Context = {
    db,
    send: {
      fetch: options.fetch ?? ((request) => fetch(request)),
      timeoutMs: options.timeoutMs ?? 10_000,
      credentials: "omit",
      user,
    },
    epoch: () => epoch,
    closed: () => closed,
    reached: () => {},
    onError,
  };

  const refresh = () => {
    for (const query of active) query.handle.refetch();
  };
  const visible = () => {
    if (globalThis.document.visibilityState === "visible") refresh();
  };
  globalThis.addEventListener?.("online", refresh);
  globalThis.document?.addEventListener("visibilitychange", visible);

  const forgetScreen = () => {
    epoch++;
    for (const query of active) query.reset();
  };
  const channel = new BroadcastChannel(database);
  channel.onmessage = ({ data }: MessageEvent<"clear">) => {
    if (data === "clear") forgetScreen();
  };

  return {
    query<T>(definition: QueryOptions<T>) {
      if (closed) throw new Error("this http client is closed");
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

    /**
     * Erases what was saved for this user, here and in the other tabs. Queries stay empty until
     * something asks for them again.
     */
    async clear() {
      forgetScreen();
      await db.clearReads();
      channel.postMessage("clear");
    },

    close() {
      if (closed) return;
      closed = true;
      globalThis.removeEventListener?.("online", refresh);
      globalThis.document?.removeEventListener("visibilitychange", visible);
      for (const query of active) query.cancel();
      channel.close();
      db.close();
    },
  };
}

export type Http = Awaited<ReturnType<typeof createHttp>>;
