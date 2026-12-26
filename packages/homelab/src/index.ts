import { mkdirSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Duplex, Readable } from "node:stream";
import { CLOSE } from "@pwduck/protocol";
import {
  type AppOptions,
  type Connection,
  createServer,
  createSseHub,
  type Session,
  scopeFromPath,
  sqlStorage,
} from "@pwduck/server";
import { type WebSocket, WebSocketServer } from "ws";
import { openDatabase } from "./sqlite.ts";

export type HomelabOptions = AppOptions & {
  /** One SQLite file per scope is created here. */
  dataDir: string;
  /** Connections silent for longer than this are dropped. Clients ping every 25 s. */
  idleMs?: number;
};

const MAX_FRAME_BYTES = 1024 * 1024;

export function createHomelabServer(options: HomelabOptions) {
  const { dataDir, idleMs = 60_000, onError = console.error, ...app } = options;
  mkdirSync(dataDir, { recursive: true });

  const scopes = new Map<string, ReturnType<typeof openScope>>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const http = createHttpServer((request, response) => {
    handle(request, response).catch((error) => {
      onError(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });

  function openScope(name: string) {
    const db = openDatabase(join(dataDir, `${name}.sqlite`));
    const connections = new Set<Connection>();
    const server = createServer({
      ...app,
      storage: sqlStorage(db),
      connections: () => [...connections, ...sse.connections()],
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

  /** The SSE fallback: GET opens the stream, POST sends a frame on it. */
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://host");
    const name = scopeFromPath(url.pathname);
    if (!name) return void response.writeHead(404).end();

    if (request.method === "GET" && request.headers.accept === "text/event-stream") {
      const stream = scopeOf(name).sse.open();
      response.writeHead(200, Object.fromEntries(stream.headers));
      const body = Readable.fromWeb(stream.body as never);
      response.on("close", () => body.destroy());
      body.pipe(response);
      return;
    }
    if (request.method !== "POST") return void response.writeHead(426).end();

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_FRAME_BYTES) return void response.writeHead(413).end();
      chunks.push(chunk as Buffer);
    }
    const connectionId = url.searchParams.get("conn") ?? "";
    const status = scopeOf(name).sse.post(connectionId, Buffer.concat(chunks).toString());
    response.writeHead(status).end();
  }

  function accept(socket: WebSocket, scopeName: string) {
    const { server, connections } = scopeOf(scopeName);

    let session: Session | undefined;
    const connection: Connection = {
      send: (data) => socket.send(data),
      close: (code) => socket.close(code),
      load: () => session,
      save: (next) => {
        session = next;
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

  http.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const scope = scopeFromPath(new URL(request.url ?? "/", "http://host").pathname);
    if (!scope) return socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    sockets.handleUpgrade(request, socket, head, (ws) => accept(ws, scope));
  });

  return {
    /** Resolves with the port in use. */
    listen: (port: number, host = "127.0.0.1") =>
      new Promise<number>((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => resolve((http.address() as AddressInfo).port));
      }),
    async close() {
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
