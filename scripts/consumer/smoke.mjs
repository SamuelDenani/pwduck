// Run inside an empty project that installed the .tgz files. Every import below goes through
// node_modules, where Node does not strip types.
import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { openStore, startSync, WebSocketTransport } from "@pwduck/client";
import { pwduckScope, routeSync } from "@pwduck/cloudflare";
import { createHttp } from "@pwduck/http";
import { idempotent, sqlIdempotency } from "@pwduck/http/server";
import { createNodeServer, openDatabase } from "@pwduck/node";
import { PROTOCOL_VERSION } from "@pwduck/protocol";
import { memoryStorage } from "@pwduck/server";
import { registerApp } from "@pwduck/sw";
import { buildServiceWorker } from "@pwduck/sw/build";

const dir = await mkdtemp(join(tmpdir(), "pwduck-consumer-"));
const until = async (check) => {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
};

assert.equal(typeof PROTOCOL_VERSION, "number");
assert.equal(memoryStorage().seq(), 0);
assert.equal(typeof registerApp, "function");

// The service worker is made from a file of the package, read at build time.
await writeFile(join(dir, "index.html"), "<p>hello");
const { version } = await buildServiceWorker(dir);
const events = [];
runInNewContext(await readFile(join(dir, "sw.js"), "utf8"), {
  self: { addEventListener: (type) => events.push(type) },
});
assert.deepEqual(events, ["install", "activate", "message", "fetch"]);
assert.ok(version);

// Client and server over a real socket.
const server = createNodeServer({
  auth: "none",
  scopes: ["gate"],
  mutators: { add: (context, args) => context.put(`item/${args}`, args) },
  dataDir: join(dir, "data"),
  appVersion: "v1",
});
const port = await server.listen(0);
const store = await openStore("gate");
await store.enqueue("add", "x");
const sync = startSync({
  store,
  appVersion: "v1",
  transport: () => new WebSocketTransport(`ws://127.0.0.1:${port}/sync/gate`),
});
await until(async () => (await store.get("item/x")) === "x");
sync.stop();
store.close();
await server.close();

// An HTTP write against the idempotent wrapper.
const db = openDatabase(join(dir, "http.sqlite"));
db.all("CREATE TABLE writes (body TEXT)");
const add = idempotent(
  ({ text }, tx) => {
    tx.all("INSERT INTO writes VALUES (?)", text);
    return { status: 201 };
  },
  sqlIdempotency(db),
  { user: "none" },
);
const http = await createHttp({ name: "consumer", user: null, fetch: add });
await http
  .mutation({
    name: "add",
    request: (args) => new Request("https://api.test/add", { method: "POST", body: args }),
    idempotent: true,
  })
  .enqueue("y");
await until(async () => (await http.pending()).length === 0);
assert.deepEqual(
  db.all("SELECT body FROM writes").map((row) => row.body),
  ["y"],
);
http.close();
db.close();

// The Worker adapter only runs inside Cloudflare; here it has to load.
assert.equal(typeof pwduckScope({ auth: "none", scopes: [], mutators: {} }), "function");
assert.equal(routeSync(new Request("https://app.test/other"), {}, []), undefined);

await rm(dir, { recursive: true, force: true });
console.log("imports and runs: ok");
