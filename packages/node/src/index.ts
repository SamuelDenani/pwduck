import { existsSync, mkdirSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Duplex, Readable } from "node:stream";
import { CLOSE } from "@pwduck/protocol";
import {
  type Access,
  type AppOptions,
  type Connection,
  type ConnectionState,
  createServer,
  createSseHub,
  handleSync,
  MAX_FRAME_BYTES,
  parseSyncPath,
  sqlStorage,
} from "@pwduck/server";
import { type WebSocket, WebSocketServer } from "ws";
import { openDatabase } from "./sqlite.ts";
import { serveFile } from "./static.ts";

/** node:sqlite as the storage packages expect it, for the app's own tables too. */
export { openDatabase };

export type NodeOptions = AppOptions &
  Access & {
    /** One SQLite file per scope is created here. */
    dataDir: string;
    /** The built app, served on every path outside `/sync/` that `routes` does not answer. */
    staticDir?: string;
    /**
     * The app's own HTTP routes, offered every request outside `/sync/`. Return undefined to let it
     * through to `staticDir`. `auth` does not cover them.
     */
    routes?: (request: Request) => Response | undefined | Promise<Response | undefined>;
    /** Connections silent for longer than this are dropped. Clients ping every 25 s. */
    idleMs?: number;
    /** How often session expiry is checked. */
    tickMs?: number;
  };

const toRequest = (incoming: IncomingMessage) => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    for (const item of [value ?? []].flat()) headers.append(key, item);
  }
  const method = incoming.method ?? "GET";
  return new Request(new URL(incoming.url ?? "/", "http://host"), {
    method,
    headers,
    ...(method === "GET" || method === "HEAD"
      ? {}
      : { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" }),
  });
};

export function createNodeServer(options: NodeOptions) {
  const {
    dataDir,
    staticDir,
    routes,
    auth,
    scopes: declared,
    idleMs = 60_000,
    tickMs = 1000,
    onError = console.error,
    ...app
  } = options;
  mkdirSync(dataDir, { recursive: true });

  const scopes = new Map<string, ReturnType<typeof openScope>>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });

  const fileOf = (name: string) => join(dataDir, `${name}.sqlite`);

  function openScope(name: string) {
    const db = openDatabase(fileOf(name));
    const connections = new Set<Connection>();
    const server = createServer({
      ...app,
      storage: sqlStorage(db),
      connections: () => [...connections, ...sse.connections()],
      requireIdentity: auth !== "none",
      onError,
    });
    const sse = createSseHub({ receive: server.receive, idleMs });
    return { db, server, connections, sse };
  }

  function scopeOf(name: string) {
    let scope = scopes.get(name);
    if (!scope) {
      scope = openScope(name);
      scopes.set(name, scope);
    }
    return scope;
  }

  async function outsideSync(request: Request) {
    const own = await routes?.(request);
    if (own) return { response: own };
    if (staticDir === undefined) return { response: new Response(null, { status: 404 }) };
    return { response: await serveFile(staticDir, request) };
  }

  function handle(request: Request) {
    const path = parseSyncPath(new URL(request.url).pathname);
    if (!path) return outsideSync(request);
    const name = path.scope;
    if (!declared.includes(name)) return { response: new Response(null, { status: 404 }) };
    return handleSync(request, auth, {
      exists: () => existsSync(fileOf(name)),
      open: () => scopeOf(name),
    });
  }

  function accept(socket: WebSocket, scopeName: string, initial: ConnectionState) {
    const { server, connections } = scopeOf(scopeName);

    let state = initial;
    const connection: Connection = {
      send: (data) => socket.send(data),
      close: (code) => socket.close(code),
      load: () => state,
      save: (next) => {
        state = next;
      },
    };
    connections.add(connection);

    const idle = setTimeout(() => socket.terminate(), idleMs);
    socket.on("message", (data, isBinary) => {
      idle.refresh();
      if (isBinary) return socket.close(CLOSE.invalidFrame);
      try {
        server.receive(connection, data.toString());
      } catch (error) {
        // Storage failed: nothing was acked, so the client resends after reconnecting.
        onError(error);
        socket.close(1011);
      }
    });
    socket.on("error", onError);
    socket.on("close", () => {
      clearTimeout(idle);
      connections.delete(connection);
    });
  }

  const http = createHttpServer(async (incoming, outgoing) => {
    try {
      const handled = await handle(toRequest(incoming));
      // Only an upgrade can be a WebSocket, and those do not arrive here.
      const response =
        "response" in handled ? handled.response : new Response(null, { status: 426 });
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (!response.body) return void outgoing.end();
      const body = Readable.fromWeb(response.body as never);
      outgoing.on("close", () => body.destroy());
      body.pipe(outgoing);
    } catch (error) {
      onError(error);
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  });

  http.on("upgrade", async (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
    const refuse = (status: number) => socket.end(`HTTP/1.1 ${status} Refused\r\n\r\n`);
    // An upgrade socket has no error listener of its own while authentication runs.
    // Resets are normal for a client that goes away, not something to report.
    socket.on("error", () => socket.destroy());
    try {
      const request = toRequest(incoming);
      const handled = await handle(request);
      if (!("websocket" in handled)) return refuse(handled.response.status);
      const scope = parseSyncPath(new URL(request.url).pathname)?.scope as string;
      sockets.handleUpgrade(incoming, socket, head, (ws) => accept(ws, scope, handled.websocket));
    } catch (error) {
      onError(error);
      refuse(500);
    }
  });

  const timer = setInterval(() => {
    for (const { server } of scopes.values()) server.tick();
  }, tickMs);
  timer.unref();

  return {
    /** Resolves with the port in use. */
    listen: (port: number, host = "127.0.0.1") =>
      new Promise<number>((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => resolve((http.address() as AddressInfo).port));
      }),
    async close() {
      clearInterval(timer);
      for (const socket of sockets.clients) socket.terminate();
      for (const { sse } of scopes.values()) sse.close();
      const closed = new Promise((resolve) => http.close(resolve));
      http.closeAllConnections();
      await closed;
      for (const { db } of scopes.values()) db.close();
      scopes.clear();
    },
  };
}
