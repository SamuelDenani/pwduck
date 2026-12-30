import { type Db, MAX_READ_BYTES } from "./db.ts";
import { describe, type HttpError } from "./errors.ts";
import { responseOf, type SendOptions, send } from "./send.ts";

type Part = string | number | boolean | null | readonly Part[] | { [name: string]: Part };
export type Key = readonly Part[];

export type QueryOptions<T> = {
  /** Names the data. It is what gets saved and what `invalidates` matches, never the URL. */
  key: Key;
  /** Runs on every attempt, so it can use the login of the moment. */
  request: () => Request | Promise<Request>;
  /** Turns a successful response into data. Throw when the body is not what you expect. */
  parse: (response: Response) => T | Promise<T>;
  /** Data older than this leaves the screen and the disk. */
  maxAgeMs: number;
  timeoutMs?: number;
  credentials?: RequestCredentials;
};

export type QueryState<T> = {
  data: T | undefined;
  /** When the data came from the server. */
  savedAt: number | undefined;
  /** `saved` once the data is no longer what the last attempt got. */
  source: "network" | "saved" | undefined;
  /** Why the last attempt failed. Cleared by the next one that works. */
  error: HttpError | undefined;
};

export type Context = {
  db: Db;
  send: SendOptions;
  /** Grows on every `clear`, so what came before it is thrown away. */
  epoch(): number;
  closed(): boolean;
  /** An origin answered well. */
  reached(origin: string): void;
  /** A read went to disk. */
  saved(): void;
  /** False once another user logged in, in this tab or another. */
  isCurrentUser(): Promise<boolean>;
  onError(error: unknown): void;
};

/** `setTimeout` overflows past this, about 24 days, and fires at once. */
const MAX_DELAY = 2 ** 31 - 1;

/** The same text for the same key, whatever the order of the object properties. */
export const keyText = (key: Key) =>
  JSON.stringify(key, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );

const EMPTY = { data: undefined, savedAt: undefined, source: undefined } as const;

export function createQuery<T>(
  context: Context,
  options: QueryOptions<T>,
  credentials: RequestCredentials,
  watch: { add(): void; remove(): void },
) {
  const key = keyText(options.key);
  const { maxAgeMs } = options;
  const listeners = new Set<(state: QueryState<T>) => void>();
  let state: QueryState<T> = { ...EMPTY, error: undefined };
  let running: { done: Promise<void>; abort: AbortController } | undefined;
  let stale = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  let retryAt = 0;
  let epoch = context.epoch();

  /** Drops what was cleared or expired while nobody was watching. */
  function sweep() {
    if (epoch !== context.epoch()) {
      epoch = context.epoch();
      retryAt = 0;
      state = { ...EMPTY, error: undefined };
    } else if (state.savedAt !== undefined && Date.now() >= state.savedAt + maxAgeMs) {
      state = { ...EMPTY, error: state.error };
    }
  }

  function tell(listener: (state: QueryState<T>) => void) {
    try {
      listener(state);
    } catch (error) {
      context.onError(error);
    }
  }

  function set(next: QueryState<T>) {
    state = next;
    scheduleExpiry();
    for (const listener of listeners) tell(listener);
  }

  function scheduleExpiry() {
    clearTimeout(expiry);
    if (state.savedAt === undefined || listeners.size === 0) return;
    const left = state.savedAt + maxAgeMs - Date.now();
    expiry = setTimeout(
      () => expire().catch(context.onError),
      Math.min(MAX_DELAY, Math.max(0, left)),
    );
  }

  async function expire() {
    if (state.savedAt === undefined) return;
    if (Date.now() < state.savedAt + maxAgeMs) return scheduleExpiry();
    set({ ...EMPTY, error: state.error });
    // Another tab may have saved something newer. Reading also deletes what is too old.
    await load();
  }

  async function load() {
    const before = context.epoch();
    const saved = await context.db.read(key, maxAgeMs);
    if (!saved || before !== context.epoch()) return;
    if (state.savedAt !== undefined && state.savedAt >= saved.savedAt) return;
    set({ data: saved.data as T, savedAt: saved.savedAt, source: "saved", error: state.error });
  }

  function fail(error: HttpError) {
    // Without permission to read it, the saved copy goes too.
    if (error.kind === "unauthorized" || error.status === 403) {
      set({ ...EMPTY, error });
      return context.db.forget(key);
    }
    set({ ...state, source: state.savedAt === undefined ? undefined : "saved", error });
  }

  async function attempt(signal: AbortSignal) {
    sweep();
    await expire();
    await load();
    clearTimeout(later);
    if (Date.now() < retryAt) {
      later = setTimeout(refetch, Math.min(MAX_DELAY, retryAt - Date.now()));
      return;
    }
    const gone = () => signal.aborted || epoch !== context.epoch();
    const otherUser = async () => {
      if (await context.isCurrentUser()) return false;
      const message = "another user logged in under this name";
      if (!gone()) await fail({ kind: "unauthorized", message });
      return true;
    };
    if (await otherUser()) return;
    let request: Request;
    try {
      request = await options.request();
    } catch (error) {
      if (!gone()) await fail({ kind: "request", message: describe(error) });
      return;
    }
    const sendOptions = {
      ...context.send,
      credentials,
      timeoutMs: options.timeoutMs ?? context.send.timeoutMs,
    };
    const sent = await send(request, sendOptions, signal);
    // The login may have changed while the answer was on its way, and then it is not for us.
    if (gone() || sent.type === "cancelled" || (await otherUser())) return;
    if (sent.type === "failed") {
      retryAt = sent.retryAt ?? 0;
      return fail(sent.error);
    }
    retryAt = 0;
    let data: T;
    try {
      data = await options.parse(responseOf(sent));
    } catch (error) {
      // Never written over the saved copy: a login page or a captive portal answers 200 too.
      if (!gone()) await fail({ kind: "parse", status: sent.status, message: describe(error) });
      return;
    }
    if (gone()) return;
    const savedAt = Date.now();
    set({ data, savedAt, source: "network", error: undefined });
    // A listener may have cleared everything just now.
    if (gone()) return;
    context.reached(new URL(request.url).origin);
    const refused = /(^|,)\s*no-store\b/i.test(sent.headers.get("cache-control") ?? "");
    if (refused || sent.body.byteLength > MAX_READ_BYTES) return context.db.forget(key);
    await context.db.save({ key, data, savedAt, expiresAt: savedAt + maxAgeMs });
    context.saved();
  }

  /** Asks the server again. Never rejects: failures are in the state. */
  function refetch(): Promise<void> {
    if (context.closed()) return Promise.resolve();
    if (running) return running.done;
    const abort = new AbortController();
    const done = (async () => {
      do {
        stale = false;
        await attempt(abort.signal);
      } while (stale && !abort.signal.aborted);
    })()
      .catch(context.onError)
      .finally(() => {
        if (running?.abort === abort) running = undefined;
      });
    running = { done, abort };
    return done;
  }

  function cancel() {
    running?.abort.abort();
    running = undefined;
    clearTimeout(expiry);
    clearTimeout(later);
  }

  return {
    key: options.key,
    /** What was fetched may be out of date: fetch again, even if a request is in flight. */
    invalidate() {
      stale = true;
      return refetch();
    },
    /** Empties the screen after a `clear`. */
    reset() {
      cancel();
      sweep();
      set(state);
    },
    cancel,
    handle: {
      /**
       * Calls `listener` with the current state and on every change. While someone listens, the
       * query is fetched now, when the app comes back to the front and when the network returns.
       */
      subscribe(listener: (state: QueryState<T>) => void) {
        sweep();
        listeners.add(listener);
        tell(listener);
        if (listeners.size === 1) {
          watch.add();
          scheduleExpiry();
          refetch();
        }
        return () => {
          if (!listeners.delete(listener) || listeners.size > 0) return;
          watch.remove();
          cancel();
        };
      },
      refetch,
    },
  };
}
