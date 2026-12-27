import "fake-indexeddb/auto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  SseTransport,
  startSync,
  WebSocketTransport,
  withFallback,
} from "@pwduck/client";
import { afterEach, expect, test, vi } from "vitest";
import { createHomelabServer } from "./index.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), "pwduck-sse-"));
  const server = createHomelabServer({
    dataDir,
    auth: "none",
    scopes: ["gate", "missing"],
    mutators: { add: (context, args) => context.put(`item/${args as string}`, true) },
  });
  const port = await server.listen(0);
  cleanups.push(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return `127.0.0.1:${port}/sync/gate`;
}

test("falls back to SSE when WebSocket cannot connect, applying each command once", async () => {
  const address = await start();
  const store = await openStore("fallback");
  for (const item of ["1", "2", "3"]) await store.enqueue("add", item);
  const used = vi.fn();
  const sync = startSync({
    store,
    appVersion: "v1",
    transport: withFallback(
      // Stands for a proxy that breaks the upgrade.
      () => new WebSocketTransport("ws://127.0.0.1:1/sync/gate"),
      () => {
        used();
        return new SseTransport(`http://${address}`);
      },
    ),
  });
  cleanups.push(sync.stop);

  await vi.waitFor(async () => expect(await store.actions()).toEqual([]), { timeout: 4000 });
  expect(used).toHaveBeenCalledOnce();
  expect(await store.list("item/")).toHaveLength(3);
  expect(await store.cursor()).toBe(3);
});

test("rejects bad SSE requests", async () => {
  const url = `http://${await start()}`;
  expect((await fetch(url)).status).toBe(426);
  expect((await fetch(`${url}?conn=nope`, { method: "POST", body: "{}" })).status).toBe(410);
  const huge = await fetch(url, { method: "POST", body: "x".repeat(1024 * 1024 + 1) });
  expect(huge.status).toBe(413);

  const transport = new SseTransport(`${url}/missing`);
  const codes: number[] = [];
  transport.onClose((code) => codes.push(code));
  transport.send("ignored before connecting");
  await expect(transport.connect()).rejects.toThrow("1006");
  expect(codes).toEqual([1006]);
});
