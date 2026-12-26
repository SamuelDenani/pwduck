import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SseTransport, WebSocketTransport } from "@pwduck/client";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { conformance } from "../src/index.ts";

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
      restart: (name) =>
        runtime.unsafeEvictDurableObject("", "Scope", { name, webSockets: "close" }),
      async stop() {
        await runtime.dispose();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  });
}
