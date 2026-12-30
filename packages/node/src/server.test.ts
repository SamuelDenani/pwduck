import "fake-indexeddb/auto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, startSync, WebSocketTransport } from "@pwduck/client";
import { CLOSE } from "@pwduck/protocol";
import { type Mutator, Rejection } from "@pwduck/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createNodeServer, type NodeOptions } from "./index.ts";

const mutators: Record<string, Mutator> = {
  add(context, args) {
    context.put(`item/${args as string}`, true);
  },
  half(context) {
    context.put("half", true);
    throw new Rejection("no");
  },
};

let dataDir: string;
const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "pwduck-"));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(dataDir, { recursive: true, force: true });
});

async function start(port = 0, options: Partial<NodeOptions> = {}) {
  const server = createNodeServer({
    auth: "none",
    scopes: ["gate", "garage"],
    mutators,
    dataDir,
    ...options,
  });
  const actual = await server.listen(port);
  let open = true;
  const close = async () => {
    if (open) await server.close();
    open = false;
  };
  cleanups.push(close);
  return { port: actual, close };
}

let databases = 0;
async function client(port: number, scope = "gate") {
  const store = await openStore(`node-${databases++}`);
  const sync = startSync({
    store,
    appVersion: "v1",
    retryMs: 20,
    maxRetryMs: 50,
    transport: () => new WebSocketTransport(`ws://127.0.0.1:${port}/sync/${scope}`),
  });
  cleanups.push(sync.stop);
  return store;
}

const until = (check: () => Promise<void>) => vi.waitFor(check, { interval: 5, timeout: 4000 });

test("a command reaches every client of the scope and no other", async () => {
  const { port } = await start();
  const a = await client(port);
  const b = await client(port);
  const other = await client(port, "garage");
  await a.enqueue("add", "x");
  await a.enqueue("half", null);

  await until(async () => expect(await b.get("item/x")).toBe(true));
  await until(async () =>
    expect(await a.actions()).toMatchObject([{ status: "rejected", lastError: "no" }]),
  );
  expect(await a.get("item/x")).toBe(true);
  expect(await a.get("half")).toBeUndefined();
  expect(await other.list()).toEqual([]);
});

test("state, inbox and log survive a restart, and the client resumes", async () => {
  const first = await start();
  const a = await client(first.port);
  await a.enqueue("add", "before");
  await until(async () => expect(await a.actions()).toEqual([]));
  await first.close();

  await a.enqueue("add", "offline");
  await start(first.port);
  await until(async () => expect(await a.actions()).toEqual([]));
  expect(await a.cursor()).toBe(2);

  const fresh = await client(first.port);
  await until(async () => expect(await fresh.list("item/")).toHaveLength(2));
});

function raw(port: number, path = "/sync/gate") {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  return {
    socket,
    opened: new Promise((resolve) => socket.addEventListener("open", resolve)),
    closed: new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    ),
  };
}

test("refuses bad paths and frames, and drops idle connections", async () => {
  const onError = vi.fn();
  const { port } = await start(0, { onError, idleMs: 1000, appVersion: "v2" });

  expect(await raw(port, "/sync/..%2Fescape").closed).toBe(1006);
  expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);

  const binary = raw(port);
  await binary.opened;
  binary.socket.send(new Uint8Array([1]));
  expect(await binary.closed).toBe(CLOSE.invalidFrame);

  const huge = raw(port);
  await huge.opened;
  huge.socket.send("x".repeat(1024 * 1024 + 1));
  expect(await huge.closed).toBe(1009);

  expect(await raw(port).closed).toBe(1006);
});

test("closes with an error when storage fails", async () => {
  const onError = vi.fn();
  const { port } = await start(0, { onError });
  const link = raw(port);
  await link.opened;
  const hello = { type: "hello", clientId: "c", protocolVersion: 1, appVersion: "v1" };
  link.socket.send(JSON.stringify({ ...hello, cursor: 0, pending: 0 }));
  await new Promise((resolve) => link.socket.addEventListener("message", resolve));
  const { DatabaseSync } = await import("node:sqlite");
  new DatabaseSync(join(dataDir, "gate.sqlite")).exec("DROP TABLE processed_commands");
  const command = { type: "command", id: "1", name: "add", args: "x", clientTime: 0 };
  link.socket.send(JSON.stringify(command));
  expect(await link.closed).toBe(1011);
  expect(onError).toHaveBeenCalled();
});

test("the app's routes come before the files, with the body of any method", async () => {
  const staticDir = join(dataDir, "dist");
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, "page.txt"), "a file");
  const { port } = await start(0, {
    staticDir,
    async routes(request) {
      const { pathname } = new URL(request.url);
      if (pathname !== "/api/echo") return;
      return new Response(`${request.method} ${await request.text()}`);
    },
  });
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, init);
    return [response.status, await response.text()];
  };
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    expect(await call("/api/echo", { method, body: "hi" })).toEqual([200, `${method} hi`]);
  }
  expect(await call("/api/echo")).toEqual([200, "GET "]);
  expect(await call("/page.txt")).toEqual([200, "a file"]);
  expect((await call("/api/none"))[0]).toBe(404);
});
