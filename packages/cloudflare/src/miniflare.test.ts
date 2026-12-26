import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, startSync, WebSocketTransport } from "@pwduck/client";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";

let script: string;
let dataDir: string;
const cleanups: (() => unknown)[] = [];

beforeAll(async () => {
  const input = new URL("../test/worker.ts", import.meta.url).pathname;
  const bundle = await rolldown({ input });
  script = (await bundle.generate({ format: "es" })).output[0].code;
  await bundle.close();
  dataDir = mkdtempSync(join(tmpdir(), "pwduck-cf-"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

async function start() {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2026-12-01",
      durableObjects: { SCOPE: { className: "Scope", useSQLite: true } },
      resourcePersistencePath: dataDir,
    }),
  );
  const url = await runtime.ready;
  cleanups.push(() => runtime.dispose());
  return { runtime, url: `ws://${url.host}` };
}

let databases = 0;
async function client(url: string, scope: string) {
  const store = await openStore(`cloudflare-${databases++}`);
  let connections = 0;
  const sync = startSync({
    store,
    appVersion: "v1",
    retryMs: 20,
    maxRetryMs: 50,
    transport: () => {
      connections++;
      return new WebSocketTransport(`${url}/sync/${scope}`);
    },
  });
  cleanups.push(sync.stop);
  return { store, connections: () => connections };
}

const until = (check: () => Promise<void>) => vi.waitFor(check, { interval: 10, timeout: 10_000 });
const evict = (runtime: Miniflare, name: string, webSockets: "close" | "hibernate") =>
  runtime.unsafeEvictDurableObject("", "Scope", { name, webSockets });

test("a command comes back as ack and patch to every client of the scope", async () => {
  const { url } = await start();
  const a = await client(url, "gate");
  const b = await client(url, "gate");
  const other = await client(url, "garage");
  await a.store.enqueue("add", "x");
  await a.store.enqueue("half", null);

  await until(async () => expect(await b.store.get("item/x")).toBe(true));
  await until(async () =>
    expect(await a.store.actions()).toMatchObject([{ status: "rejected", lastError: "no" }]),
  );
  expect(await a.store.get("half")).toBeUndefined();
  expect(await other.store.list()).toEqual([]);
});

test("a hibernated object keeps its connections and answers the next command", async () => {
  const { runtime, url } = await start();
  const a = await client(url, "sleepy");
  await a.store.enqueue("add", "1");
  await until(async () => expect(await a.store.actions()).toEqual([]));

  await evict(runtime, "sleepy", "hibernate");
  await a.store.enqueue("add", "2");
  await until(async () => expect(await a.store.actions()).toEqual([]));
  expect(await a.store.list("item/")).toHaveLength(2);
  expect(a.connections()).toBe(1);
});

test("state, inbox and log survive the object being evicted", async () => {
  const { runtime, url } = await start();
  const a = await client(url, "evicted");
  await a.store.enqueue("add", "kept");
  await until(async () => expect(await a.store.actions()).toEqual([]));

  await evict(runtime, "evicted", "close");
  await until(async () => expect(a.connections()).toBeGreaterThan(1));
  const fresh = await client(url, "evicted");
  await until(async () => expect(await fresh.store.get("item/kept")).toBe(true));
  expect(await fresh.store.cursor()).toBe(1);
});

test("only serves the sync path, and only as a WebSocket", async () => {
  const { runtime } = await start();
  expect((await runtime.dispatchFetch("http://host/other")).status).toBe(404);
  expect((await runtime.dispatchFetch("http://host/sync/gate")).status).toBe(426);
});
