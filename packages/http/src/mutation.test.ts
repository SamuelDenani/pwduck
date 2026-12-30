import "fake-indexeddb/auto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import { createHttp, type HttpOptions } from "./index.ts";
import { idempotent, type SqlDatabase, type SyncHandler, sqlIdempotency } from "./server.ts";

const API = "https://api.test";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllGlobals();
});

function sqlite(): SqlDatabase {
  const db = new DatabaseSync(":memory:");
  cleanups.push(() => db.close());
  return {
    all: (sql, ...params) => db.prepare(sql).all(...params) as Record<string, unknown>[],
    transaction(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

type Report = { line: string };

/**
 * A back end with a real database. `before` can answer in its place, and `after` sees the answer on
 * the way back, where it can lose it.
 */
function backend() {
  const db = sqlite();
  db.all("CREATE TABLE reports (line TEXT NOT NULL, user TEXT NOT NULL)");
  const add: SyncHandler<SqlDatabase> = ({ text, user }, tx) => {
    const { line } = JSON.parse(text) as Report;
    tx.all("INSERT INTO reports VALUES (?, ?)", line, user);
    if (line === "boom") throw new Error("boom");
    if (line === "bad") return { status: 422, body: { error: "no such line" } };
    return { status: 201, body: { line } };
  };
  const handle = idempotent(add, sqlIdempotency(db), { user: "none", onError: () => {} });
  const state = {
    before: undefined as undefined | ((request: Request) => Response | undefined),
    after: undefined as undefined | ((response: Response) => Response),
    requests: [] as Request[],
  };
  return Object.assign(state, {
    lines: () => db.all("SELECT line FROM reports").map((row) => row.line),
    fetch: async (request: Request) => {
      state.requests.push(request.clone());
      if (new URL(request.url).pathname === "/lines") return Response.json(["a"]);
      const instead = state.before?.(request);
      if (instead) return instead;
      const response = await handle(request);
      return state.after ? state.after(response) : response;
    },
  });
}

const down = () => {
  throw new TypeError("fetch failed");
};
const status = (code: number, headers: Record<string, string> = {}) => {
  return () => new Response("nope", { status: code, headers });
};

let databases = 0;
async function client(options: Partial<HttpOptions> & Pick<HttpOptions, "fetch">) {
  const http = await createHttp({
    name: `writes-${databases++}`,
    user: null,
    retryMs: 10,
    maxRetryMs: 20,
    ...options,
  });
  cleanups.push(http.close);
  return http;
}

const post = (line: string, origin = API) =>
  new Request(`${origin}/reports`, { method: "POST", body: JSON.stringify({ line }) });

const report = {
  name: "report",
  request: ({ line }: Report) => post(line),
  idempotent: true as const,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => unknown) => vi.waitFor(check, { interval: 5, timeout: 3000 });
type Http = Awaited<ReturnType<typeof client>>;
const drained = (http: Http) => until(async () => expect(await http.pending()).toEqual([]));
const settled = (http: Http, expected: object[]) =>
  until(async () => expect(await http.pending()).toMatchObject(expected));

test("sends a write and takes it off the queue", async () => {
  const api = backend();
  const http = await client({ fetch: api.fetch });
  const id = await http.mutation(report).enqueue({ line: "7" });
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
  expect(api.requests[0]?.headers.get("idempotency-key")).toBe(id);
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  expect(api.requests[0]?.credentials).toBe("omit");
});

test("keeps writes while the server is down, then sends them in order", async () => {
  const api = backend();
  api.before = down;
  const http = await client({ fetch: api.fetch });
  const send = http.mutation(report);
  for (const line of ["1", "2", "3"]) await send.enqueue({ line });
  await settled(http, [
    { status: "pending", error: { kind: "connection" }, args: { line: "1" } },
    { status: "pending", attempts: 0 },
    { status: "pending", attempts: 0 },
  ]);
  api.before = undefined;
  await drained(http);
  expect(api.lines()).toEqual(["1", "2", "3"]);
});

test("applies once when the answer is lost after the effect", async () => {
  const api = backend();
  let lost = 2;
  api.after = (response) => (lost-- > 0 ? down() : response);
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "7" });
  await drained(http);
  expect(api.requests).toHaveLength(3);
  expect(api.lines()).toEqual(["7"]);
  expect(new Set(api.requests.map((r) => r.headers.get("idempotency-key"))).size).toBe(1);
});

test("applies once with two tabs open", async () => {
  const api = backend();
  api.before = down;
  const name = `tabs-${databases++}`;
  const first = await client({ name, fetch: api.fetch });
  const second = await client({ name, fetch: api.fetch });
  const seen = vi.fn();
  const stop = second.subscribe(seen);
  const a = first.mutation(report);
  const b = second.mutation(report);
  await a.enqueue({ line: "1" });
  await b.enqueue({ line: "2" });
  await a.enqueue({ line: "3" });
  await until(() => expect(seen).toHaveBeenCalled());

  let running = 0;
  let most = 0;
  const slow = async (request: Request) => {
    most = Math.max(most, ++running);
    await sleep(10);
    running--;
    return api.fetch(request);
  };
  api.before = undefined;
  const third = await client({ name, fetch: slow });
  const fourth = await client({ name, fetch: slow });
  third.mutation(report);
  fourth.mutation(report);
  await drained(second);
  expect(api.lines()).toEqual(["1", "2", "3"]);
  expect(most).toBeLessThanOrEqual(1);
  stop();
});

test("sends what was queued before a reload", async () => {
  const api = backend();
  api.before = down;
  const name = `reload-${databases++}`;
  const before = await client({ name, fetch: api.fetch, retryMs: 60_000, maxRetryMs: 60_000 });
  await before.mutation(report).enqueue({ line: "7" });
  await settled(before, [{ error: { kind: "connection" } }]);
  before.close();

  api.before = undefined;
  const after = await client({ name, fetch: api.fetch });
  after.mutation(report);
  await drained(after);
  expect(api.lines()).toEqual(["7"]);
});

test("a reload during a send does not apply twice", async () => {
  const api = backend();
  const name = `midflight-${databases++}`;
  // The server applies, and the page goes away before hearing about it.
  const before = await client({
    name,
    fetch: async (request) => {
      await api.fetch(request);
      before.close();
      return down();
    },
  });
  await before.mutation(report).enqueue({ line: "7" });
  await until(() => expect(api.requests).toHaveLength(1));
  await sleep(10);

  const after = await client({ name, fetch: api.fetch });
  after.mutation(report);
  await drained(after);
  expect(api.requests).toHaveLength(2);
  expect(api.lines()).toEqual(["7"]);
});

test("a 4xx rejects with what the server said, and the rest goes on", async () => {
  const api = backend();
  const http = await client({ fetch: api.fetch });
  const send = http.mutation(report);
  const id = await send.enqueue({ line: "bad" });
  await send.enqueue({ line: "7" });
  await settled(http, [
    { status: "rejected", reason: '{"error":"no such line"}', error: { status: 422 } },
  ]);
  // The handler had written before refusing.
  expect(api.lines()).toEqual(["7"]);
  await http.dismiss(id);
  expect(await http.pending()).toEqual([]);
});

test("an HTML error page is not used as the reason", async () => {
  const api = backend();
  api.before = () =>
    new Response("<p>blocked", { status: 403, headers: { "content-type": "text/html" } });
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ status: "rejected", reason: "HTTP 403" }]);
});

test("a 401 pauses the writes until the login", async () => {
  const api = backend();
  api.before = status(401);
  const http = await client({ fetch: api.fetch });
  const send = http.mutation(report);
  await send.enqueue({ line: "1" });
  await send.enqueue({ line: "2" });
  await settled(http, [{ error: { kind: "unauthorized" } }, { attempts: 0 }]);
  await sleep(60);
  expect(api.requests).toHaveLength(1);

  api.before = undefined;
  await http.resume();
  await drained(http);
  expect(api.lines()).toEqual(["1", "2"]);
});

test("a write that expires is rejected, not sent and not dropped", async () => {
  const api = backend();
  api.before = down;
  const http = await client({ fetch: api.fetch, retryMs: 60_000, maxRetryMs: 60_000 });
  await http.mutation({ ...report, expiresMs: 40 }).enqueue({ line: "7" });
  await settled(http, [{ status: "rejected", reason: "expired", args: { line: "7" } }]);
  api.before = undefined;
  await sleep(20);
  expect(api.requests).toHaveLength(1);
  expect(api.lines()).toEqual([]);
});

test("gives up on a 500 after five attempts", async () => {
  const api = backend();
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "boom" });
  await settled(http, [{ status: "rejected", attempts: 5, error: { kind: "server" } }]);
  expect(api.requests).toHaveLength(5);
  expect(api.lines()).toEqual([]);
});

test.each([408, 429, 502, 530])("a %i does not count toward giving up", async (code) => {
  const api = backend();
  let times = 8;
  api.before = () => (times-- > 0 ? status(code)() : undefined);
  const http = await client({ fetch: api.fetch, retryMs: 2, maxRetryMs: 2 });
  await http.mutation(report).enqueue({ line: "7" });
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
});

test("waits for Retry-After, even when something wakes the queue", async () => {
  const api = backend();
  api.before = status(429, { "retry-after": "1" });
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ error: { status: 429 } }]);
  api.before = undefined;
  await http
    .query({
      key: ["lines"],
      request: () => new Request(`${API}/lines`),
      parse: (r) => r.json(),
      maxAgeMs: 1000,
    })
    .refetch();
  await sleep(100);
  expect(api.lines()).toEqual([]);
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
});

test("keeps a write whose answer is a web page, or fails parse", async () => {
  const api = backend();
  api.before = () => new Response("<p>Sign in", { headers: { "content-type": "text/html" } });
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ status: "pending", error: { kind: "parse", status: 200 } }]);
  api.before = undefined;
  await drained(http);

  let ok = false;
  const strict = http.mutation({
    ...report,
    name: "strict",
    parse: () => {
      if (!ok) throw new Error("not yet");
    },
  });
  await strict.enqueue({ line: "8" });
  await settled(http, [{ error: { kind: "parse", message: "not yet" } }]);
  ok = true;
  await drained(http);
  expect(api.lines()).toEqual(["7", "8"]);
});

test("an origin that is down does not hold back another", async () => {
  const api = backend();
  api.before = (request) => (request.url.startsWith("https://gone.test") ? down() : undefined);
  const http = await client({ fetch: api.fetch });
  const gone = http.mutation({
    ...report,
    name: "gone",
    request: ({ line }: Report) => post(line, "https://gone.test"),
  });
  await gone.enqueue({ line: "1" });
  await gone.enqueue({ line: "2" });
  await http.mutation(report).enqueue({ line: "3" });
  await settled(http, [{ args: { line: "1" } }, { args: { line: "2" } }]);
  expect(api.lines()).toEqual(["3"]);
});

test("a good answer from the origin wakes its writes", async () => {
  const api = backend();
  api.before = down;
  const http = await client({ fetch: api.fetch, retryMs: 60_000, maxRetryMs: 60_000 });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ error: { kind: "connection" } }]);
  api.before = undefined;
  await http
    .query({
      key: ["lines"],
      request: () => new Request(`${API}/lines`),
      parse: (r) => r.json(),
      maxAgeMs: 1000,
    })
    .refetch();
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
});

test("the network coming back wakes the writes", async () => {
  const window = new EventTarget();
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("removeEventListener", window.removeEventListener.bind(window));
  const api = backend();
  api.before = down;
  const http = await client({ fetch: api.fetch, retryMs: 60_000, maxRetryMs: 60_000 });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ error: { kind: "connection" } }]);
  api.before = undefined;
  window.dispatchEvent(new Event("online"));
  await drained(http);
});

test("fetches the queries again once confirmed, in every tab", async () => {
  const api = backend();
  const name = `invalidate-${databases++}`;
  const http = await client({ name, fetch: api.fetch });
  const other = await client({ name, fetch: api.fetch });
  const fetched: string[] = [];
  const query = (from: Http, line: string) =>
    from.query({
      key: ["live", line],
      request: () => {
        fetched.push(line);
        return new Request(`${API}/lines`);
      },
      parse: (r) => r.json(),
      maxAgeMs: 1000,
    });
  query(http, "1").subscribe(() => {});
  query(other, "2").subscribe(() => {});
  http
    .query({
      key: ["stops"],
      request: () => {
        fetched.push("stops");
        return new Request(`${API}/lines`);
      },
      parse: (r) => r.json(),
      maxAgeMs: 1000,
    })
    .subscribe(() => {});
  await until(() => expect(fetched).toHaveLength(3));
  fetched.length = 0;
  await http.mutation({ ...report, invalidates: [["live"]] }).enqueue({ line: "7" });
  await until(() => expect(fetched.sort()).toEqual(["1", "2"]));
});

test("a name nobody registered waits, and so does what comes after", async () => {
  const api = backend();
  api.before = down;
  const name = `unknown-${databases++}`;
  const before = await client({ name, fetch: api.fetch });
  await before.mutation({ ...report, name: "old" }).enqueue({ line: "1" });
  await before.mutation(report).enqueue({ line: "2" });
  before.close();

  api.before = undefined;
  const after = await client({ name, fetch: api.fetch });
  after.mutation(report);
  await settled(after, [{ error: { kind: "request" } }, { attempts: 0 }]);
  expect(api.lines()).toEqual([]);
  after.mutation({ ...report, name: "old" });
  await drained(after);
  expect(api.lines()).toEqual(["1", "2"]);
});

test("a request that cannot be built is tried again", async () => {
  const api = backend();
  let ready = false;
  const http = await client({ fetch: api.fetch });
  await http
    .mutation({
      ...report,
      request: ({ line }: Report) => {
        if (!ready) throw new Error("no token yet");
        return post(line);
      },
    })
    .enqueue({ line: "7" });
  await settled(http, [{ error: { kind: "request", message: "no token yet" } }]);
  ready = true;
  await drained(http);
});

test("a write the app cancels stays queued", async () => {
  const api = backend();
  let abort = new AbortController();
  abort.abort();
  const http = await client({ fetch: api.fetch });
  await http
    .mutation({
      ...report,
      request: ({ line }: Report) => new Request(post(line), { signal: abort.signal }),
    })
    .enqueue({ line: "7" });
  await sleep(30);
  expect(await http.pending()).toMatchObject([{ status: "pending" }]);
  expect(api.requests).toHaveLength(0);
  abort = new AbortController();
  await drained(http);
});

test("clear drops the writes, says which, and reaches the other tabs", async () => {
  const api = backend();
  api.before = down;
  const name = `wipe-${databases++}`;
  const http = await client({ name, fetch: api.fetch });
  const other = await client({ name, fetch: api.fetch });
  const changed = vi.fn();
  other.subscribe(changed);
  await http.mutation(report).enqueue({ line: "7" });
  const dropped = await http.clear();
  expect(dropped).toMatchObject([{ args: { line: "7" } }]);
  expect(await other.pending()).toEqual([]);
  await until(() => expect(changed).toHaveBeenCalled());
  api.before = undefined;
  await sleep(40);
  expect(api.lines()).toEqual([]);
});

test("refuses a mutation that is not idempotent or lives too long", async () => {
  const onError = vi.fn();
  const http = await client({ fetch: backend().fetch, onError });
  expect(() => http.mutation({ ...report, idempotent: false as never })).toThrow("idempotent");
  expect(() => http.mutation({ ...report, expiresMs: 30 * 24 * 60 * 60 * 1000 })).toThrow("29");
  expect(() => http.mutation({ ...report, credentials: "include" })).toThrow("user");
  await expect(http.mutation(report).enqueue({ line: (() => {}) as never })).rejects.toThrow();
  http.subscribe(() => {
    throw new Error("listener");
  });
  await http.dismiss("nothing");
  expect(onError).toHaveBeenCalled();
});

test("a redirect never confirms a write", async () => {
  const api = backend();
  api.before = () => new Response(null, { status: 302, headers: { location: `${API}/lines` } });
  const http = await client({ fetch: api.fetch });
  await http.mutation(report).enqueue({ line: "7" });
  await settled(http, [{ status: "pending", error: { kind: "parse" } }]);
  expect(api.requests[0]?.redirect).toBe("manual");
  // A browser hides what the redirect was.
  api.before = () => Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" });
  const asked = api.requests.length;
  await until(() => expect(api.requests.length).toBeGreaterThan(asked + 1));
  await settled(http, [{ status: "pending", error: { kind: "parse" } }]);
  api.before = undefined;
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
});

test("a write nothing can send holds only its own origin", async () => {
  const api = backend();
  api.before = down;
  const name = "renamed";
  const old = await client({ name, fetch: api.fetch });
  await old.mutation(report).enqueue({ line: "1" });
  await settled(old, [{ attempts: 1 }]);
  old.close();
  api.before = undefined;
  // The next version of the app has another name for it.
  const http = await client({ name, fetch: api.fetch });
  const other = {
    ...report,
    name: "other",
    request: ({ line }: Report) => post(line, "https://other.test"),
  };
  await http.mutation(other).enqueue({ line: "2" });
  await settled(http, [{ name: "report", error: { kind: "request" } }]);
  expect(api.lines()).toEqual(["2"]);
});

test("resume counts for a 401 that is still on its way", async () => {
  const api = backend();
  let answer: ((response: Response) => void) | undefined;
  let held = true;
  const http = await client({
    fetch: (request) => {
      if (!held) return api.fetch(request);
      held = false;
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    },
  });
  await http.mutation(report).enqueue({ line: "7" });
  await until(() => expect(answer).toBeDefined());
  await http.resume();
  answer?.(new Response("", { status: 401 }));
  await drained(http);
  expect(api.lines()).toEqual(["7"]);
});

test("a tab of the previous user sends nothing with the login of the next", async () => {
  const api = backend();
  api.before = down;
  const name = "shared-browser";
  const ana = await client({ name, user: "ana", fetch: api.fetch });
  await ana.mutation(report).enqueue({ line: "7" });
  await settled(ana, [{ attempts: 1 }]);
  await client({ name, user: "bia", fetch: api.fetch });
  api.before = undefined;
  const asked = api.requests.length;
  await ana.mutation(report).enqueue({ line: "8" });
  await sleep(100);
  expect(api.requests.length).toBe(asked);
  expect((await ana.pending()).length).toBe(2);
  // Ana logs in again.
  await ana.resume();
  await drained(ana);
  expect(api.lines()).toEqual(["7", "8"]);
});

test.each(Array.from({ length: 24 }, (_, i) => i + 1))(
  "a wait of %i ms that ends while the queue is read is not lost",
  async (ms) => {
    // A clock that moves on every reading, so a wait can end between any two of them.
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now++);
    cleanups.push(() => clock.mockRestore());
    const api = backend();
    let times = 3;
    api.before = () => (times-- > 0 ? status(502)() : undefined);
    const http = await client({ fetch: api.fetch, retryMs: ms, maxRetryMs: ms, random: () => 1 });
    await http.mutation(report).enqueue({ line: "7" });
    await drained(http);
    expect(api.lines()).toEqual(["7"]);
  },
);
