// The two origins of the test: a static host for the front, and a back that can fail in the ways a
// homelab behind a tunnel fails.
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { openDatabase } from "@pwduck/node";
import { rolldown } from "rolldown";
import { idempotent, sqlIdempotency } from "../src/server.ts";

export const FRONT = "http://localhost:4820";

const listen = (server: Server, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

export async function startFront() {
  const bundle = await rolldown({
    input: new URL("./app/app.ts", import.meta.url).pathname,
    platform: "browser",
  });
  const script = (await bundle.generate({ format: "es" })).output[0].code;
  await bundle.close();
  const page = await readFile(new URL("./app/index.html", import.meta.url));

  const server = createServer((request, response) => {
    const isScript = request.url === "/app.js";
    response.writeHead(200, { "content-type": isScript ? "text/javascript" : "text/html" });
    response.end(isScript ? script : page);
  });
  await listen(server, 4820, "localhost");
  return { close: () => close(server) };
}

/** `tunnel` answers like a proxy with nothing behind it: an error page with no CORS headers. */
export type Mode = "up" | "tunnel" | "gateway" | "lose";

const cors = { "access-control-allow-origin": FRONT, vary: "origin" };

async function toRequest(incoming: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk);
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    for (const item of [value ?? []].flat()) headers.append(key, item);
  }
  const method = incoming.method ?? "GET";
  return new Request(new URL(incoming.url ?? "/", "http://back"), {
    method,
    headers,
    ...(method === "POST" ? { body: Buffer.concat(chunks) } : {}),
  });
}

export function createBack(file: string) {
  const db = openDatabase(file);
  db.all("CREATE TABLE IF NOT EXISTS reports (line TEXT NOT NULL)");
  const reports = () => db.all("SELECT line FROM reports").map((row) => row.line as string);
  const add = idempotent(
    ({ text }, tx) => {
      tx.all("INSERT INTO reports VALUES (?)", (JSON.parse(text) as { line: string }).line);
      return { status: 201 };
    },
    sqlIdempotency(db),
    { user: "none" },
  );
  const state = { mode: "up" as Mode, posts: 0 };
  let server: Server | undefined;

  async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
    if (state.mode === "tunnel") {
      outgoing.writeHead(530, { "content-type": "text/html" }).end("<h1>error 1033</h1>");
      return;
    }
    if (state.mode === "gateway") {
      outgoing.writeHead(502, cors).end("bad gateway");
      return;
    }
    if (incoming.method === "OPTIONS") {
      outgoing
        .writeHead(204, {
          ...cors,
          "access-control-allow-methods": "GET, POST",
          "access-control-allow-headers": "content-type, idempotency-key",
        })
        .end();
      return;
    }
    const json = (body: unknown) => {
      outgoing.writeHead(200, { ...cors, "content-type": "application/json" });
      outgoing.end(JSON.stringify(body));
    };
    if (incoming.method === "POST") {
      state.posts++;
      const response = await add(await toRequest(incoming));
      // The effect is committed, and the client never hears about it.
      if (state.mode === "lose") {
        state.mode = "up";
        incoming.socket.destroy();
        return;
      }
      outgoing.writeHead(response.status, { ...cors, ...Object.fromEntries(response.headers) });
      outgoing.end(await response.text());
      return;
    }
    if (incoming.url === "/lines") return json(["line 7", "line 8"]);
    if (incoming.url === "/positions") return json("bus 7 near the square");
    json(reports());
  }

  return Object.assign(state, {
    reports,
    async start() {
      server = createServer((incoming, outgoing) => void serve(incoming, outgoing));
      await listen(server, 4821, "127.0.0.1");
    },
    /** Nothing listens: connections are refused. */
    async stop() {
      if (server) await close(server);
      server = undefined;
    },
    async dispose() {
      await this.stop();
      db.close();
    },
  });
}
