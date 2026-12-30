import type { Db, Queued } from "./db.ts";
import { describe, type HttpError } from "./errors.ts";
import type { Key } from "./query.ts";
import { responseOf, type SendOptions, type Sent, send } from "./send.ts";
import { uuidv7 } from "./uuid.ts";

export type MutationOptions<Args> = {
  /** What goes to disk with the arguments. Register the same names every time the app opens. */
  name: string;
  /**
   * Runs on every attempt, so it can use the login of the moment. The same arguments must give the
   * same body: the server refuses a key that comes back with another one.
   */
  request: (args: Args) => Request | Promise<Request>;
  /**
   * The server applies a repeated `Idempotency-Key` once. Required, because after a timeout there
   * is no telling whether the write arrived.
   */
  idempotent: true;
  /** Key prefixes of the queries to fetch again once the server confirms. */
  invalidates?: Key[];
  /** A write not confirmed by then is rejected. 29 days at most, and by default. */
  expiresMs?: number;
  /**
   * Checks a successful answer: throw to keep the write queued. Without it, an HTML answer keeps it
   * queued, since that is a login page or a captive portal.
   */
  parse?: (response: Response) => unknown;
  timeoutMs?: number;
  credentials?: RequestCredentials;
};

/** A write the app can show: waiting to be confirmed, or rejected. */
export type Write = {
  id: string;
  name: string;
  args: unknown;
  createdAt: number;
  status: "pending" | "rejected";
  attempts: number;
  /** Why the last attempt failed. `unauthorized` means it waits for `resume`. */
  error?: HttpError;
  /** What the server said when it rejected the write, or `expired`. */
  reason?: string;
};

export const writeOf = (queued: Queued): Write => ({
  id: queued.id,
  name: queued.name,
  args: queued.args,
  createdAt: queued.createdAt,
  status: queued.status,
  attempts: queued.attempts,
  ...(queued.error === undefined ? {} : { error: queued.error }),
  ...(queued.reason === undefined ? {} : { reason: queued.reason }),
});

// Under the 30 days the server remembers a key, so an old write is never applied twice.
const MAX_EXPIRES_MS = 29 * 24 * 60 * 60 * 1000;
const MAX_SERVER_ERRORS = 5;
const MAX_DELAY = 2 ** 31 - 1;

type Definition = Omit<MutationOptions<unknown>, "credentials"> & {
  credentials: RequestCredentials;
};

export type QueueContext = {
  db: Db;
  /** Name of the lock that lets one tab send at a time. */
  lock: string;
  send: SendOptions;
  /** False once another user logged in, in this tab or another. */
  isCurrentUser(): Promise<boolean>;
  retryMs: number;
  maxRetryMs: number;
  random: () => number;
  epoch(): number;
  closed(): boolean;
  /** Something in the queue changed. */
  changed(): void;
  confirmed(invalidates: Key[]): void;
  onError(error: unknown): void;
};

export function createQueue(context: QueueContext) {
  const { db } = context;
  const definitions = new Map<string, Definition>();
  let abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining = false;
  let again = false;

  /** Looks at the queue, unless it is already being looked at, in which case it looks twice. */
  function kick() {
    if (context.closed()) return;
    again = true;
    if (!draining) drain();
  }

  async function drain() {
    draining = true;
    try {
      while (again && !context.closed()) {
        again = false;
        await navigator.locks.request(context.lock, pass);
      }
    } catch (error) {
      // Closing while a round is running takes the database away from under it.
      if (!context.closed()) context.onError(error);
    } finally {
      draining = false;
    }
  }

  async function update(id: string, change: (write: Queued) => Queued) {
    const found = await db.update(id, change);
    context.changed();
    return found;
  }

  const reject = (write: Queued, reason: string, error?: HttpError) =>
    update(write.id, ({ error: _, ...rest }) => ({
      ...rest,
      status: "rejected",
      reason,
      ...(error === undefined ? {} : { error }),
    }));

  function delay(failures: number) {
    const most = Math.min(context.maxRetryMs, context.retryMs * 2 ** (failures - 1));
    return most / 2 + (context.random() * most) / 2;
  }

  /** Keeps the write and waits before the next attempt. Resolves to when that is. */
  async function postpone(write: Queued, error: HttpError, extra: Partial<Queued> = {}) {
    const failures = write.failures + 1;
    const notBefore = Date.now() + delay(failures);
    await update(write.id, (current) => ({
      ...current,
      ...extra,
      error,
      failures,
      notBefore,
      retryAt: extra.retryAt ?? 0,
    }));
    return Math.max(notBefore, extra.retryAt ?? 0);
  }

  /** `done` lets the next write of the same origin go. Otherwise, when to look again. */
  async function attempt(
    write: Queued,
    definition: Definition,
    request: Request,
    origin: string,
    round: { gone: () => boolean; signal: AbortSignal },
  ): Promise<"done" | number> {
    const { gone, signal } = round;
    const queued = await update(write.id, ({ error: _, ...rest }) => ({
      ...rest,
      origin,
      attempts: rest.attempts + 1,
    }));
    // Dismissed while the round was on the ones before it.
    if (!queued) return "done";
    // Following a redirect turns a POST into a GET, whose success would confirm a write never made.
    const outgoing = new Request(request, { redirect: "manual" });
    outgoing.headers.set("idempotency-key", write.id);
    const options = {
      ...context.send,
      credentials: definition.credentials,
      timeoutMs: definition.timeoutMs ?? context.send.timeoutMs,
    };
    // The signal of this round: `stop` while the line above ran has already aborted it.
    const sent = await send(outgoing, options, signal);
    if (gone()) return Number.POSITIVE_INFINITY;
    if (sent.type === "cancelled") {
      const notBefore = Date.now() + delay(write.failures + 1);
      await update(write.id, (current) => ({ ...current, notBefore }));
      return notBefore;
    }
    if (sent.type === "failed") return failed(write, sent);
    try {
      await check(definition, sent);
    } catch (error) {
      const parse = { kind: "parse" as const, status: sent.status, message: describe(error) };
      return gone() ? Number.POSITIVE_INFINITY : postpone(write, parse);
    }
    if (gone()) return Number.POSITIVE_INFINITY;
    await db.remove(write.id);
    context.changed();
    context.confirmed(definition.invalidates ?? []);
    return "done";
  }

  async function check(definition: Definition, sent: Extract<Sent, { type: "response" }>) {
    if (definition.parse) await definition.parse(responseOf(sent));
    else if (sent.headers.get("content-type")?.includes("text/html")) {
      throw new Error("the answer is an HTML page");
    }
  }

  async function failed(write: Queued, sent: Extract<Sent, { type: "failed" }>) {
    const { error, retryAt, detail } = sent;
    if (error.kind === "client") {
      await reject(write, detail ?? error.message, error);
      return "done";
    }
    if (error.kind === "unauthorized") {
      let resumed = false;
      await update(write.id, (current) => {
        // `resume` while this was in flight: the answer is about the login of before.
        resumed = current.resumed !== write.resumed;
        return resumed ? current : { ...current, error };
      });
      return resumed ? Date.now() : Number.POSITIVE_INFINITY;
    }
    if (error.kind === "server") {
      const serverErrors = write.serverErrors + 1;
      if (serverErrors >= MAX_SERVER_ERRORS) {
        await reject(write, detail ?? error.message, error);
        return "done";
      }
      return postpone(write, error, { serverErrors, ...(retryAt ? { retryAt } : {}) });
    }
    return postpone(write, error, retryAt ? { retryAt } : {});
  }

  /** Rejects what is too old. Resolves to the others, and when the first of them expires. */
  async function expire() {
    let next = Number.POSITIVE_INFINITY;
    const pending: Queued[] = [];
    for (const write of await db.writes()) {
      if (write.status !== "pending") continue;
      if (Date.now() >= write.expiresAt) await reject(write, "expired");
      else {
        next = Math.min(next, write.expiresAt);
        pending.push(write);
      }
    }
    return { pending, next };
  }

  /** One round through the queue: FIFO for each origin, one request at a time. */
  async function pass() {
    const epoch = context.epoch();
    const gone = () => context.closed() || epoch !== context.epoch();
    const { signal } = abort;
    if (context.closed()) return;
    clearTimeout(timer);
    const blocked = new Set<string>();
    const { pending, ...expiry } = await expire();
    let { next } = expiry;

    /**
     * A write that cannot be sent holds its origin. With no origin yet, there is no telling what
     * may overtake it, so it holds everything: false.
     */
    const hold = ({ origin }: Queued) => {
      if (origin !== undefined) blocked.add(origin);
      return origin !== undefined;
    };

    for (const write of pending) {
      // Its request would carry the login of someone else.
      if (!(await context.isCurrentUser())) break;
      if (gone()) return;
      // Time passed on the ones before it. The next round rejects it.
      if (Date.now() >= write.expiresAt) continue;
      if (write.origin !== undefined && blocked.has(write.origin)) continue;

      const due = Math.max(write.notBefore, write.retryAt);
      // Read once: a wait that ends between two readings would be left with no timer.
      const waiting = Date.now() < due;
      if (write.error?.kind === "unauthorized" || waiting) {
        if (waiting) next = Math.min(next, due);
        if (hold(write)) continue;
        break;
      }

      const definition = definitions.get(write.name);
      if (!definition) {
        const message = `no mutation is registered as ${write.name}`;
        // Written once: every write is announced to the other tabs, which look again.
        if (write.error?.message !== message) {
          await update(write.id, (current) => ({
            ...current,
            error: { kind: "request", message },
          }));
        }
        if (hold(write)) continue;
        break;
      }

      let request: Request;
      let origin: string;
      try {
        request = await definition.request(write.args);
        origin = new URL(request.url).origin;
      } catch (error) {
        if (gone()) return;
        const failure = { kind: "request" as const, message: describe(error) };
        next = Math.min(next, await postpone(write, failure));
        if (hold(write)) continue;
        break;
      }
      if (gone()) return;
      if (blocked.has(origin)) continue;
      const outcome = await attempt(write, definition, request, origin, { gone, signal });
      if (gone()) return;
      if (outcome === "done") continue;
      next = Math.min(next, outcome);
      blocked.add(origin);
    }

    if (next !== Number.POSITIVE_INFINITY) {
      timer = setTimeout(kick, Math.min(MAX_DELAY, Math.max(0, next - Date.now())));
    }
  }

  return {
    kick,

    register<Args>(options: MutationOptions<Args>, credentials: RequestCredentials) {
      if (options.idempotent !== true) throw new Error("a mutation has to be idempotent");
      const expiresMs = options.expiresMs ?? MAX_EXPIRES_MS;
      if (expiresMs > MAX_EXPIRES_MS) throw new Error("a write expires in 29 days at most");
      definitions.set(options.name, { ...(options as MutationOptions<unknown>), credentials });
      kick();
      return {
        /** Resolves with the id of the write once it is on disk, not once it is sent. */
        async enqueue(args: Args) {
          const createdAt = Date.now();
          const id = uuidv7(createdAt);
          await db.add({
            id,
            name: options.name,
            args,
            createdAt,
            expiresAt: createdAt + expiresMs,
            status: "pending",
            attempts: 0,
            failures: 0,
            serverErrors: 0,
            notBefore: 0,
            retryAt: 0,
          });
          context.changed();
          kick();
          return id;
        },
      };
    },

    /** Gives up on what is in flight. */
    stop() {
      clearTimeout(timer);
      abort.abort();
      abort = new AbortController();
    },
  };
}
