import { mkdirSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { CLOSE } from "@pwduck/protocol";
import {
  type Connection,
  createServer,
  type Mutator,
  type Session,
  sqlStorage,
} from "@pwduck/server";
import { type WebSocket, WebSocketServer } from "ws";
import { openDatabase } from "./sqlite.ts";

export type HomelabOptions = {
  mutators: Record<string, Mutator>;
  /** One SQLite file per scope is created here. */
  dataDir: string;
  appVersion?: string;
  /** Connections silent for longer than this are dropped. Clients ping every 25 s. */
  idleMs?: number;
  onError?: (error: unknown) => void;
};

/** The scope is the last segment of `/sync/<scope>`. It becomes a file name, hence the rule. */
const SCOPE_PATH = /^\/sync\/([A-Za-z0-9_-]{1,64})$/;
const MAX_FRAME_BYTES = 1024 * 1024;

export function createHomelabServer(options: HomelabOptions) {
  const { dataDir, idleMs = 60_000, onError = console.error } = options;
  mkdirSync(dataDir, { recursive: true });

  const scopes = new Map<string, ReturnType<typeof openScope>>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const http = createHttpServer((_request, response) => response.writeHead(404).end());

  function openScope(name: string) {
    const db = openDatabase(join(dataDir, `${name}.sqlite`));
    const connections = new Set<Connection>();
    const server = createServer({
      storage: sqlStorage(db),
      mutators: options.mutators,
      connections: () => connections,
      ...(options.appVersion === undefined ? {} : { appVersion: options.appVersion }),
      onError,
    });
    return { db, server, connections };
  }

  function accept(socket: WebSocket, scopeName: string) {
    let scope = scopes.get(scopeName);
    if (!scope) {
      scope = openScope(scopeName);
      scopes.set(scopeName, scope);
    }
    const { server, connections } = scope;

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
    const scope = SCOPE_PATH.exec(new URL(request.url ?? "/", "http://host").pathname)?.[1];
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
      await new Promise((resolve) => http.close(resolve));
      for (const { db } of scopes.values()) db.close();
      scopes.clear();
    },
  };
}
