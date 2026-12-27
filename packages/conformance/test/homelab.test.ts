import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SseTransport, WebSocketTransport } from "@pwduck/client";
import { createHomelabServer } from "@pwduck/homelab";
import { appOptions, auth, conformance, scopes } from "../src/index.ts";

for (const [name, scheme, Transport] of [
  ["WebSocket", "ws", WebSocketTransport],
  ["SSE", "http", SseTransport],
] as const) {
  conformance(`homelab over ${name}`, async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "pwduck-conformance-"));
    const create = () => createHomelabServer({ ...appOptions, auth, scopes, dataDir, tickMs: 50 });
    let server = create();
    const port = await server.listen(0);
    return {
      transport: (scope, query) =>
        new Transport(`${scheme}://127.0.0.1:${port}/sync/${scope}?${query}`),
      url: (scope) => `http://127.0.0.1:${port}/sync/${scope}`,
      stored: async (scope) => readdirSync(dataDir).some((file) => file.startsWith(`${scope}.`)),
      async restart() {
        await server.close();
        server = create();
        await server.listen(port);
      },
      async stop() {
        await server.close();
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  });
}
