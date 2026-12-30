/** What a handler answers. `body` is sent as JSON. */
export type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };

/** One write, read in full before the transaction starts. */
export type Call = {
  /** A copy, with the body still to be read. */
  request: Request;
  user: string;
  key: string;
  bytes: Uint8Array;
  text: string;
};

export type Handler<Tx> = (call: Call, tx: Tx) => Reply | Promise<Reply>;
/** For a storage whose transaction cannot hold across an `await`, like `sqlIdempotency`. */
export type SyncHandler<Tx> = (call: Call, tx: Tx) => Reply;

export type KeptReply = { status: number; headers: Record<string, string>; body: string | null };
export type Kept = { fingerprint: string; reply: KeptReply };

export type Slot = {
  user: string;
  key: string;
  fingerprint: string;
  now: number;
  expiresAt: number;
};

export interface IdempotencyStorage<Tx = unknown> {
  /**
   * All in one transaction: returns what is kept for this user and key and has not expired, or else
   * runs `effect` and keeps its reply. When `effect` throws, nothing it wrote may remain.
   */
  run(slot: Slot, effect: (tx: Tx) => KeptReply | Promise<KeptReply>): Kept | Promise<Kept>;
}

/** A storage that takes a `SyncHandler`, so an asynchronous one does not compile. */
export type SynchronousStorage<Tx> = IdempotencyStorage<Tx> & { readonly synchronous: true };

export type SqlValue = string | number;

/** The little of a synchronous SQLite driver that is needed, as in `@pwduck/server`. */
export interface SqlDatabase {
  all(sql: string, ...params: SqlValue[]): Record<string, unknown>[];
  transaction<T>(work: () => T): T;
}

/**
 * Keeps replies beside the app's tables, in node:sqlite or a Durable Object. The handler writes
 * through the same database and has to be synchronous, so the transaction holds nothing else.
 */
export function sqlIdempotency(db: SqlDatabase): SynchronousStorage<SqlDatabase> {
  db.all(
    "CREATE TABLE IF NOT EXISTS pwduck_idempotency (user TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, reply TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (user, key))",
  );
  db.all("CREATE INDEX IF NOT EXISTS pwduck_idempotency_at ON pwduck_idempotency (expires_at)");

  /** What the handler writes through, shut once it has returned. */
  function lend() {
    let open = true;
    const check = () => {
      if (!open) throw new Error("the transaction of this write is over");
    };
    const tx: SqlDatabase = {
      all: (sql, ...params) => {
        check();
        return db.all(sql, ...params);
      },
      transaction: (work) => {
        check();
        return db.transaction(work);
      },
    };
    const shut = () => {
      open = false;
    };
    return { tx, shut };
  }

  return {
    synchronous: true,
    run: ({ user, key, fingerprint, now, expiresAt }, effect) =>
      db.transaction(() => {
        db.all("DELETE FROM pwduck_idempotency WHERE expires_at <= ?", now);
        const [row] = db.all(
          "SELECT fingerprint, reply FROM pwduck_idempotency WHERE user = ? AND key = ?",
          user,
          key,
        );
        if (row) {
          const reply = JSON.parse(row.reply as string) as KeptReply;
          return { fingerprint: row.fingerprint as string, reply };
        }
        const { tx, shut } = lend();
        let reply: KeptReply | Promise<KeptReply>;
        try {
          reply = effect(tx);
        } finally {
          shut();
        }
        if (reply instanceof Promise) {
          reply.catch(() => {});
          throw new Error("this storage needs a synchronous handler");
        }
        db.all(
          "INSERT INTO pwduck_idempotency VALUES (?, ?, ?, ?, ?)",
          user,
          key,
          fingerprint,
          JSON.stringify(reply),
          expiresAt,
        );
        return { fingerprint, reply };
      }),
  };
}

export type IdempotentOptions = {
  /**
   * Who is writing, so a key belongs to one person. Undefined answers 401. `none` for a server with
   * no login has to be said out loud.
   */
  user: "none" | ((request: Request) => string | undefined | Promise<string | undefined>);
  /** 1 MiB unless said otherwise. */
  maxBodyBytes?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
};

/** How long a key is remembered. The client gives up on a write before this. */
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

const reply = (status: number, error: string) => Response.json({ error }, { status });

async function readBody(request: Request, most: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > most) return;
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
}

/** Tells one write from another: method, path and body. */
async function fingerprintOf(request: Request, bytes: Uint8Array) {
  const { pathname, search } = new URL(request.url);
  // A form gets a new random boundary every time it is built.
  const boundary = /^multipart\/.*?boundary="?([^";]+)/i.exec(
    request.headers.get("content-type") ?? "",
  )?.[1];
  let body = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  if (boundary) body = body.replaceAll(boundary, "boundary");
  const data = new TextEncoder().encode(`${request.method} ${pathname}${search}\n${body}`);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Carries a reply that is not a success out of the transaction, which rolls back. */
class Refused extends Error {
  readonly reply: KeptReply;
  constructor(kept: KeptReply) {
    super("refused");
    this.reply = kept;
  }
}

function kept({ status = 200, headers = {}, body }: Reply): KeptReply {
  const json = body === undefined ? null : JSON.stringify(body);
  const out = {
    status,
    headers: { ...(json === null ? {} : { "content-type": "application/json" }), ...headers },
    body: json,
  };
  // Throws on a reply that cannot be sent, while the effect can still be undone.
  responseOf(out);
  if (status >= 400) throw new Refused(out);
  return out;
}

const responseOf = ({ status, headers, body }: KeptReply) =>
  new Response(body, { status, headers });

/**
 * Wraps a write so that a repeated `Idempotency-Key` runs it once. The effect and the key commit
 * together. A reply of 400 or more undoes what the handler wrote and is not kept.
 *
 * CORS is the app's: allow the `Idempotency-Key` header, and expose `Retry-After` if it sends one.
 */
export function idempotent<Tx>(
  handler: SyncHandler<Tx>,
  storage: SynchronousStorage<Tx>,
  options: IdempotentOptions,
): (request: Request) => Promise<Response>;
export function idempotent<Tx>(
  handler: Handler<Tx>,
  storage: IdempotencyStorage<Tx> & { readonly synchronous?: never },
  options: IdempotentOptions,
): (request: Request) => Promise<Response>;
export function idempotent<Tx>(
  handler: Handler<Tx>,
  storage: IdempotencyStorage<Tx>,
  options: IdempotentOptions,
) {
  const { maxBodyBytes = 1024 * 1024, now = Date.now, onError = console.error } = options;

  return async (request: Request): Promise<Response> => {
    try {
      const user = options.user === "none" ? "" : await options.user(request);
      if (user === undefined) return reply(401, "login required");
      const key = request.headers.get("idempotency-key");
      if (!key || key.length > 200) return reply(400, "Idempotency-Key required");
      const bytes = await readBody(request, maxBodyBytes);
      if (!bytes) return reply(413, "body too large");
      const fingerprint = await fingerprintOf(request, bytes);
      const copy = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        ...(bytes.length ? { body: bytes } : {}),
      });
      const call = { request: copy, user, key, bytes, text: new TextDecoder().decode(bytes) };
      const at = now();
      const found = await storage.run(
        { user, key, fingerprint, now: at, expiresAt: at + KEPT_MS },
        (tx) => {
          const out = handler(call, tx);
          return out instanceof Promise ? out.then(kept) : kept(out);
        },
      );
      if (found.fingerprint !== fingerprint) {
        return reply(422, "Idempotency-Key was used for another request");
      }
      return responseOf(found.reply);
    } catch (error) {
      if (error instanceof Refused) return responseOf(error.reply);
      onError(error);
      return reply(500, "internal error");
    }
  };
}
