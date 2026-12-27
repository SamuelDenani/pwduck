import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SseTransport, WebSocketTransport } from "@pwduck/client";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { conformance, scopes } from "../src/index.ts";

for (const [name, scheme, Transport] of [
  ["WebSocket", "ws", WebSocketTransport],
  ["SSE", "http", SseTransport],
] as const) {
  conformance(`cloudflare over ${name}`, async () => {
    const input = new URL("./worker.ts", import.meta.url).pathname;
    const bundle = await rolldown({ input });
    const script = (await bundle.generate({ format: "es" })).output[0].code;
    await bundle.close();

    const dataDir = mkdtempSync(join(tmpdir(), "pwduck-conformance-"));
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
    return {
      transport: (scope, query) => new Transport(`${scheme}://${url.host}/sync/${scope}?${query}`),
      url: (scope) => `http://${url.host}/sync/${scope}`,
      async stored(scope) {
        const id = (await runtime.getDurableObjectNamespace("SCOPE")).idFromName(scope);
        const file = join(dataDir, "do", "-Scope", `${id}.sqlite`);
        if (!existsSync(file)) return false;
        // An undeclared scope must not even get an object. A declared one may, but with no tables.
        if (!scopes.includes(scope)) return true;
        const db = new DatabaseSync(file, { readOnly: true });
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
        db.close();
        return tables.some((table) => !String(table.name).startsWith("_cf_"));
      },
      restart: (name) =>
        runtime.unsafeEvictDurableObject("", "Scope", { name, webSockets: "close" }),
      async stop() {
        await runtime.dispose();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  });
}
