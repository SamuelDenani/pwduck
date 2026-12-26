import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildServiceWorker } from "./build.ts";
import { activate, cacheKey, install, start, type WorkerScope } from "./worker.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pwduck-sw-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const ORIGIN = "https://app.test";

/** A browser: Cache Storage in memory and a server that serves `dir`. */
function browser() {
  const stores = new Map<string, Map<string, Response>>();
  const downloads: string[] = [];
  const state = { offline: false };
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        match: async (key: string) => store.get(key)?.clone(),
        put: async (key: string, response: Response) => void store.set(key, response),
      };
    },
  };
  const listeners: Record<string, (event: never) => void> = {};
  const scope = {
    caches: caches as unknown as CacheStorage,
    location: { origin: ORIGIN },
    skipped: false,
    async skipWaiting() {
      scope.skipped = true;
    },
    addEventListener(type: string, listener: (event: never) => void) {
      listeners[type] = listener;
    },
    fetch: (async (input: string | Request) => {
      if (state.offline) throw new TypeError("offline");
      const path = new URL(typeof input === "string" ? input : input.url, ORIGIN).pathname;
      downloads.push(path);
      try {
        const file = path.endsWith("/") ? `${path}index.html` : path;
        return new Response(await readFile(join(dir, decodeURI(file))));
      } catch {
        return new Response(null, { status: 404 });
      }
    }) as typeof fetch,
  };
  const emit = async (type: string, extra: object = {}) => {
    let pending: Promise<unknown> | undefined;
    const keep = (p: Promise<unknown>) => {
      pending = p;
    };
    listeners[type]?.({ waitUntil: keep, respondWith: keep, ...extra } as never);
    return pending;
  };
  return { scope: scope satisfies WorkerScope, stores, downloads, state, emit };
}

async function write(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), content);
  }
}

/** Builds the app and boots the generated sw.js in `page`. */
async function deploy(page: ReturnType<typeof browser>) {
  const manifest = await buildServiceWorker(dir);
  const script = await readFile(join(dir, "sw.js"), "utf8");
  runInNewContext(script, { self: page.scope, crypto, URL, Response });
  return manifest;
}

const get = (page: ReturnType<typeof browser>, path: string, mode = "no-cors") =>
  page.emit("fetch", { request: { method: "GET", url: ORIGIN + path, mode } }) as Promise<Response>;

test("lists hashed files and changes version with their content", async () => {
  await write({ "index.html": "<p>1", "js/app.js": "a", "docs/index.html": "d" });
  const first = await buildServiceWorker(dir);
  expect(Object.keys(first.files)).toEqual(["/", "/docs/", "/js/app.js", "/version.json"]);
  expect((await buildServiceWorker(dir)).version).toBe(first.version);
  expect(JSON.parse(await readFile(join(dir, "version.json"), "utf8"))).toEqual({
    version: first.version,
  });
  await write({ "js/app.js": "b" });
  expect((await buildServiceWorker(dir)).version).not.toBe(first.version);
});

test("after install the app loads with no network", async () => {
  await write({ "index.html": "<p>1", "app.js": "a" });
  const page = browser();
  await deploy(page);
  await page.emit("install");
  await page.emit("activate");
  page.state.offline = true;

  expect(await (await get(page, "/app.js")).text()).toBe("a");
  expect(await (await get(page, "/orders/42", "navigate")).text()).toBe("<p>1");
  expect(await get(page, "/unknown.png")).toBeUndefined();
});

test("an update downloads only what changed and drops the old cache", async () => {
  await write({ "index.html": "<p>1", "app.js": "a", "logo.svg": "l" });
  const page = browser();
  const first = await deploy(page);
  await page.emit("install");

  await write({ "app.js": "b" });
  page.downloads.length = 0;
  const second = await deploy(page);
  await page.emit("install");
  expect(page.downloads.sort()).toEqual(["/app.js", "/version.json"]);
  expect([...page.stores.keys()]).toEqual([`pwduck-${first.version}`, `pwduck-${second.version}`]);

  await page.emit("activate");
  expect([...page.stores.keys()]).toEqual([`pwduck-${second.version}`]);
  expect(await (await get(page, "/app.js")).text()).toBe("b");
  expect(await (await get(page, "/logo.svg")).text()).toBe("l");
});

test("a failed update leaves the previous version working", async () => {
  await write({ "index.html": "<p>1", "app.js": "a" });
  const page = browser();
  const first = await buildServiceWorker(dir);
  await install(page.scope, first);

  await write({ "app.js": "b" });
  const second = await buildServiceWorker(dir);
  await write({ "app.js": "changed again mid deploy" });
  await expect(install(page.scope, second)).rejects.toThrow("/app.js");
  expect([...page.stores.keys()]).toEqual([`pwduck-${first.version}`]);

  await rm(join(dir, "app.js"));
  await expect(install(page.scope, second)).rejects.toThrow("/app.js");
  const cached = await (await page.scope.caches.open(`pwduck-${first.version}`)).match("/app.js");
  expect(await cached?.text()).toBe("a");
  await activate(page.scope, first);
  expect([...page.stores.keys()]).toHaveLength(1);
});

test("leaves other requests alone and skips waiting when told", async () => {
  await write({ "app.js": "a" });
  const page = browser();
  const manifest = await buildServiceWorker(dir);
  start(page.scope, manifest);
  const key = (url: string, method = "GET", mode = "no-cors") =>
    cacheKey(page.scope, manifest, { url, method, mode });
  expect(key(`${ORIGIN}/app.js`)).toBe("/app.js");
  expect(key(`${ORIGIN}/app.js`, "POST")).toBeUndefined();
  expect(key("https://other.test/app.js")).toBeUndefined();
  expect(key(`${ORIGIN}/sync/gate`, "GET", "navigate")).toBeUndefined();
  expect(key(`${ORIGIN}/x`, "GET", "navigate")).toBeUndefined();
  expect(await get(page, "/sync/gate")).toBeUndefined();

  await page.emit("message", { data: "other" });
  expect(page.scope.skipped).toBe(false);
  await page.emit("message", { data: "skipWaiting" });
  expect(page.scope.skipped).toBe(true);
});
