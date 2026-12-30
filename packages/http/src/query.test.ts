import "fake-indexeddb/auto";
import { afterEach, expect, test, vi } from "vitest";
import { createHttp, type HttpOptions, type QueryState } from "./index.ts";

const URL_OF = "https://api.test/lines";
const DAY = 24 * 60 * 60 * 1000;

let databases = 0;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllGlobals();
});

type Answer = (request: Request) => Response | Promise<Response>;

const json =
  (value: unknown, headers: Record<string, string> = {}): Answer =>
  () =>
    Response.json(value, { headers });
const status =
  (code: number, headers: Record<string, string> = {}): Answer =>
  () =>
    new Response("nope", { status: code, headers });
const down: Answer = () => {
  throw new TypeError("fetch failed");
};
/** Never answers, like a connection that went nowhere. */
const hang: Answer = (request) =>
  new Promise((_, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason));
  });

/** A server whose next answers are whatever `answer` says. */
function server(first: Answer) {
  const state = { answer: first, seen: [] as Request[] };
  return Object.assign(state, {
    fetch: async (request: Request) => {
      state.seen.push(request);
      return state.answer(request);
    },
  });
}

async function client(options: Partial<HttpOptions> = {}) {
  const http = await createHttp({ name: `http-${databases++}`, user: null, ...options });
  cleanups.push(http.close);
  return http;
}

const parse = (response: Response) => response.json() as Promise<string[]>;
const lines = { key: ["lines"], request: () => new Request(URL_OF), parse, maxAgeMs: DAY };

/** Subscribes and keeps every state. */
function watch<T>(query: { subscribe(l: (state: QueryState<T>) => void): () => void }) {
  const seen: QueryState<T>[] = [];
  const stop = query.subscribe((state) => seen.push(state));
  return { seen, stop, now: () => seen.at(-1) as QueryState<T> };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => void) => vi.waitFor(check, { interval: 5, timeout: 3000 });

/** What a query made now finds on disk, with the server gone. */
async function onDisk(http: Awaited<ReturnType<typeof client>>, api: ReturnType<typeof server>) {
  api.answer = down;
  const query = http.query(lines);
  const view = watch(query);
  await query.refetch();
  return view.now().data;
}

/** A first visit that saved `["a"]`, and a second one where `answer` is what happens. */
async function revisit(answer: Answer, options: Partial<HttpOptions> = {}) {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch, ...options });
  await http.query(lines).refetch();
  api.answer = answer;
  const query = http.query(lines);
  const view = watch(query);
  await query.refetch();
  return { api, http, query, view };
}

test("shows the answer of the network, then the saved copy on the next visit", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  const first = http.query(lines);
  const view = watch(first);
  // Joins the fetch that subscribing started, and waits until it is on disk too.
  await first.refetch();
  expect(view.now()).toMatchObject({ data: ["a"], source: "network", error: undefined });
  expect(api.seen[0]?.credentials).toBe("omit");

  api.answer = json(["b"]);
  const again = watch(http.query(lines));
  await until(() => expect(again.now().data).toEqual(["b"]));
  expect(again.seen.map((s) => [s.source, s.data])).toEqual([
    [undefined, undefined],
    ["saved", ["a"]],
    ["network", ["b"]],
  ]);
});

test.each([
  ["the network is down", down, undefined],
  ["the answer takes too long", hang, undefined],
  ["the service behind the tunnel is stopped", status(502), 502],
  ["the tunnel is down", status(530), 530],
])("keeps showing the saved data when %s", async (_, answer, code) => {
  const { view } = await revisit(answer, { timeoutMs: 30 });
  expect(view.now()).toMatchObject({ data: ["a"], source: "saved" });
  expect(view.now().error).toMatchObject({ kind: "connection" });
  expect(view.now().error?.status).toBe(code);
});

test("names the timeout", async () => {
  const { view } = await revisit(hang, { timeoutMs: 30 });
  expect(view.now().error?.message).toBe("timeout");
});

test("an HTML page with status 200 is an error, and never replaces the saved copy", async () => {
  const page: Answer = () =>
    new Response("<!doctype html><title>Sign in</title>", {
      headers: { "content-type": "text/html" },
    });
  const { api, http, view } = await revisit(page);
  expect(view.now()).toMatchObject({ data: ["a"], source: "saved" });
  expect(view.now().error).toMatchObject({ kind: "parse", status: 200 });
  expect(await onDisk(http, api)).toEqual(["a"]);
});

test("a 401 shows the error without saved data and forgets it", async () => {
  const { api, http, view } = await revisit(status(401));
  expect(view.now()).toMatchObject({ data: undefined, source: undefined, savedAt: undefined });
  expect(view.now().error).toMatchObject({ kind: "unauthorized", status: 401 });
  expect(await onDisk(http, api)).toBeUndefined();
});

test("a 403 hides the saved data too", async () => {
  const { view } = await revisit(status(403));
  expect(view.now().data).toBeUndefined();
  expect(view.now().error?.kind).toBe("client");
});

test.each([
  [404, "client"],
  [500, "server"],
])("a %i is an error beside the saved data", async (code, kind) => {
  const { view } = await revisit(status(code));
  expect(view.now()).toMatchObject({ data: ["a"], source: "saved" });
  expect(view.now().error).toMatchObject({ kind, status: code });
});

test("an error with no saved data has no source", async () => {
  const http = await client({ fetch: server(down).fetch });
  const query = http.query(lines);
  const view = watch(query);
  await query.refetch();
  expect(view.now()).toMatchObject({ data: undefined, source: undefined });
});

test("a no-store answer is shown and not saved, and removes what was saved", async () => {
  const headers = { "cache-control": "private, no-store" };
  const { api, http, view } = await revisit(json(["secret"], headers));
  expect(view.now()).toMatchObject({ data: ["secret"], source: "network" });
  expect(await onDisk(http, api)).toBeUndefined();
});

test("an answer over 1 MB is shown and not saved", async () => {
  const { api, http, view } = await revisit(json(["x".repeat(1024 * 1024)]));
  expect(view.now().source).toBe("network");
  expect(await onDisk(http, api)).toBeUndefined();
});

test("expired data leaves the screen and the disk", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  // Long enough that a busy machine gets through the next lines before it expires.
  const query = http.query({ ...lines, maxAgeMs: 500 });
  const view = watch(query);
  await query.refetch();
  expect(view.now().data).toEqual(["a"]);

  api.answer = down;
  await query.refetch();
  expect(view.now().data).toEqual(["a"]);
  await until(() => expect(view.now().data).toBeUndefined());
  expect(view.now()).toMatchObject({ source: undefined, error: { kind: "connection" } });
  // Asked with a longer lifetime, so only a deleted copy is missing.
  expect(await onDisk(http, api)).toBeUndefined();
});

test("data that expired while closed is never shown", async () => {
  const api = server(json(["a"]));
  const name = `expired-${databases++}`;
  const first = await client({ name, fetch: api.fetch });
  await first.query({ ...lines, maxAgeMs: 20 }).refetch();
  first.close();
  await sleep(30);

  const again = await client({ name, fetch: api.fetch });
  expect(await onDisk(again, api)).toBeUndefined();
});

test("a long lifetime does not overflow the timer", async () => {
  const http = await client({ fetch: server(json(["a"])).fetch });
  const view = watch(http.query({ ...lines, maxAgeMs: 30 * DAY }));
  await until(() => expect(view.now().data).toEqual(["a"]));
  await sleep(30);
  expect(view.now().data).toEqual(["a"]);
});

test("data held by a query nobody watched does not come back after it expires", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  const query = http.query({ ...lines, maxAgeMs: 20 });
  await query.refetch();
  await sleep(30);
  api.answer = down;
  expect(watch(query).seen[0]?.data).toBeUndefined();
});

test("each user has their own saved data", async () => {
  const api = server(json(["ana's"]));
  const ana = await client({ name: "switch", user: "ana", fetch: api.fetch });
  await ana.query(lines).refetch();
  ana.close();
  expect(() => ana.query(lines)).toThrow("closed");

  const bia = await client({ name: "switch", user: "bia", fetch: api.fetch });
  expect(await onDisk(bia, api)).toBeUndefined();

  const back = await client({ name: "switch", user: "ana", fetch: api.fetch });
  expect(await onDisk(back, api)).toEqual(["ana's"]);
});

test("clear empties this tab and the others, and an answer in flight is thrown away", async () => {
  const api = server(json(["a"]));
  const name = `clear-${databases++}`;
  const http = await client({ name, fetch: api.fetch });
  const other = await client({ name, fetch: api.fetch });
  const query = http.query(lines);
  const view = watch(query);
  const theirs = other.query(lines);
  const second = watch(theirs);
  await Promise.all([query.refetch(), theirs.refetch()]);
  expect([view.now().data, second.now().data]).toEqual([["a"], ["a"]]);

  let release = () => {};
  api.answer = () =>
    new Promise((resolve) => {
      release = () => resolve(Response.json(["late"]));
    });
  const pending = query.refetch();
  await until(() => expect(api.seen).toHaveLength(3));
  await http.clear();
  release();
  await pending;
  expect(view.now()).toMatchObject({ data: undefined, error: undefined });
  await until(() => expect(second.now().data).toBeUndefined());
  expect(await onDisk(http, api)).toBeUndefined();
});

test("keeps at most 200 reads, dropping the least recently used", async () => {
  const echo: Answer = (request) => Response.json(new URL(request.url).pathname);
  const api = server(echo);
  const http = await client({ fetch: api.fetch });
  const read = (n: number) =>
    http.query({
      key: ["n", n],
      request: () => new Request(`https://api.test/${n}`),
      parse: (response) => response.json(),
      maxAgeMs: DAY,
    });
  for (let n = 0; n < 200; n++) await read(n).refetch();
  // Using the oldest one keeps it.
  api.answer = down;
  await read(0).refetch();
  api.answer = echo;
  await read(200).refetch();

  api.answer = down;
  const saved = async (n: number) => {
    const query = read(n);
    await query.refetch();
    return watch(query).seen[0]?.data;
  };
  expect([await saved(0), await saved(1), await saved(200)]).toEqual(["/0", undefined, "/200"]);
}, 20_000);

test("saves under the key, whatever the URL or the order of its properties", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  const make = (key: { a: number; b: number }, token: string) => ({
    ...lines,
    key: ["q", key],
    request: () => new Request(`${URL_OF}?token=${token}`),
  });
  await http.query(make({ a: 1, b: 2 }, "one")).refetch();
  api.answer = down;
  const query = http.query(make({ b: 2, a: 1 }, "two"));
  await query.refetch();
  expect(watch(query).seen[0]?.data).toEqual(["a"]);
});

test("waits for Retry-After before asking again", async () => {
  const api = server(status(429, { "retry-after": "1" }));
  const http = await client({ fetch: api.fetch });
  const query = http.query(lines);
  const view = watch(query);
  await query.refetch();
  expect(view.now().error).toMatchObject({ kind: "connection", status: 429 });

  api.answer = json(["a"]);
  await query.refetch();
  expect(api.seen).toHaveLength(1);
  await until(() => expect(view.now().data).toEqual(["a"]));
  expect(api.seen).toHaveLength(2);
});

test("a cancelled request changes nothing", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  const abort = new AbortController();
  const query = http.query({
    ...lines,
    request: () => new Request(URL_OF, { signal: abort.signal }),
  });
  const view = watch(query);
  await query.refetch();
  expect(view.now().data).toEqual(["a"]);
  api.answer = hang;
  const pending = query.refetch();
  await until(() => expect(api.seen).toHaveLength(2));
  abort.abort();
  await pending;
  await query.refetch();
  expect(view.now()).toMatchObject({ data: ["a"], source: "network", error: undefined });
});

test("stops with the last listener, and starts again with the next", async () => {
  const api = server(hang);
  const http = await client({ fetch: api.fetch });
  const query = http.query(lines);
  const stop = query.subscribe(() => {});
  await until(() => expect(api.seen).toHaveLength(1));
  stop();
  stop();
  expect(api.seen[0]?.signal.aborted).toBe(true);

  api.answer = json(["a"]);
  const view = watch(query);
  await until(() => expect(view.now().data).toEqual(["a"]));
});

test("asks again when the network returns or the app comes back to the front", async () => {
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  vi.stubGlobal("addEventListener", window.addEventListener.bind(window));
  vi.stubGlobal("removeEventListener", window.removeEventListener.bind(window));
  vi.stubGlobal("document", document);
  const api = server(json(["a"]));
  const name = "woken";
  const http = await client({ name, fetch: api.fetch });
  const query = http.query(lines);
  const view = watch(query);
  await query.refetch();

  api.answer = json(["b"]);
  window.dispatchEvent(new Event("online"));
  await until(() => expect(api.seen).toHaveLength(2));
  // Over only once saved: until then the next event would join this fetch. `refetch` would tell,
  // but would ask again if it were already over.
  await vi.waitFor(async () =>
    expect(await savedData(`pwduck-http:${JSON.stringify([name, null])}`)).toEqual(["b"]),
  );
  document.dispatchEvent(new Event("visibilitychange"));
  await sleep(20);
  expect(api.seen).toHaveLength(2);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  await until(() => expect(api.seen).toHaveLength(3));

  view.stop();
  window.dispatchEvent(new Event("online"));
  await sleep(20);
  expect(api.seen).toHaveLength(3);
});

test("credentials need a user", async () => {
  await expect(createHttp({ name: "c", user: null, credentials: "include" })).rejects.toThrow(
    "user",
  );
  const http = await client();
  expect(() => http.query({ ...lines, credentials: "include" })).toThrow("user");

  const api = server(json(["a"]));
  const anonymous = await client({ fetch: api.fetch });
  const query = anonymous.query({
    ...lines,
    request: () => new Request(URL_OF, { headers: { authorization: "Bearer x" } }),
  });
  const view = watch(query);
  await query.refetch();
  expect(view.now().error?.kind).toBe("request");
  expect(api.seen).toHaveLength(0);

  const logged = await client({ user: "ana", credentials: "include", fetch: api.fetch });
  await logged.query(lines).refetch();
  expect(api.seen[0]?.credentials).toBe("include");
});

test("a request that cannot be built is an error", async () => {
  const http = await client({ fetch: server(json([])).fetch });
  const query = http.query({
    ...lines,
    request: () => {
      throw new Error("no token");
    },
  });
  const view = watch(query);
  await query.refetch();
  expect(view.now().error).toEqual({ kind: "request", message: "no token" });
});

test("reports a listener that throws and data that cannot be stored", async () => {
  const onError = vi.fn();
  const http = await client({ fetch: server(json(["a"])).fetch, onError });
  const query = http.query({ ...lines, parse: () => [() => {}] });
  query.subscribe(() => {
    throw new Error("listener");
  });
  await query.refetch();
  expect(onError.mock.calls.map(([error]) => error.name)).toContain("DataCloneError");
  expect(onError.mock.calls.map(([error]) => error.message)).toContain("listener");
});

/** What the first read on disk holds. */
async function savedData(database: string) {
  const open = indexedDB.open(database);
  const db = await new Promise<IDBDatabase>((resolve) => {
    open.onsuccess = () => resolve(open.result);
  });
  const all = db.transaction("reads").objectStore("reads").getAll();
  const found = await new Promise<{ data: unknown }[]>((resolve) => {
    all.onsuccess = () => resolve(all.result);
  });
  db.close();
  return found[0]?.data;
}

/** How many reads a database holds, looking past what the client would show. */
async function stored(database: string) {
  const open = indexedDB.open(database);
  const db = await new Promise<IDBDatabase>((resolve) => {
    open.onsuccess = () => resolve(open.result);
  });
  const count = db.transaction("reads").objectStore("reads").count();
  const found = await new Promise<number>((resolve) => {
    count.onsuccess = () => resolve(count.result);
  });
  db.close();
  return found;
}

test("a query asked for while clearing finds nothing", async () => {
  const api = server(json(["a"]));
  const http = await client({ fetch: api.fetch });
  await http.query(lines).refetch();
  api.answer = down;
  const clearing = http.clear();
  const query = http.query(lines);
  const view = watch(query);
  await clearing;
  await query.refetch();
  expect(view.seen.filter((state) => state.data !== undefined)).toEqual([]);
});

test("a listener that clears on new data leaves nothing on disk", async () => {
  const api = server(json(["a"]));
  const name = "cleared-by-listener";
  const http = await client({ name, fetch: api.fetch });
  const query = http.query(lines);
  query.subscribe(({ data }) => {
    if (data) http.clear();
  });
  await query.refetch();
  expect(await stored(`pwduck-http:${JSON.stringify([name, null])}`)).toBe(0);
});

test("a clear from another tab also erases what this one saved meanwhile", async () => {
  const api = server(json(["a"]));
  const name = "cleared-elsewhere";
  const database = `pwduck-http:${JSON.stringify([name, null])}`;
  const http = await client({ name, fetch: api.fetch });
  await http.query(lines).refetch();
  expect(await stored(database)).toBe(1);
  const channel = new BroadcastChannel(database);
  channel.postMessage({ type: "clear" });
  channel.close();
  await vi.waitFor(async () => expect(await stored(database)).toBe(0));
});

test("expired data leaves the disk with no query left to ask for it", async () => {
  const api = server(json(["a"]));
  const name = "expired-unwatched";
  const database = `pwduck-http:${JSON.stringify([name, null])}`;
  const http = await client({ name, fetch: api.fetch });
  await http.query({ ...lines, maxAgeMs: 500 }).refetch();
  expect(await stored(database)).toBe(1);
  await vi.waitFor(async () => expect(await stored(database)).toBe(0));
});

test("a tab of the previous user reads nothing with the login of the next", async () => {
  const api = server(json(["a"]));
  const name = "shared-reads";
  const ana = await client({ name, user: "ana", fetch: api.fetch });
  await client({ name, user: "bia", fetch: api.fetch });
  const query = ana.query(lines);
  const view = watch(query);
  await query.refetch();
  expect(view.now()).toMatchObject({ data: undefined, error: { kind: "unauthorized" } });
  expect(api.seen).toEqual([]);
});
