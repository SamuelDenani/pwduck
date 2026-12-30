import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as ServerSocket,
  WebSocketRequestResponsePair as SocketAutoResponse,
  WebSocketPair as SocketPair,
} from "@cloudflare/workers-types";
import { CLOSE, encode } from "@pwduck/protocol";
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

// Globals of the Workers runtime, typed without pulling its whole global scope into the repo.
declare const WebSocketPair: typeof SocketPair;
declare const WebSocketRequestResponsePair: typeof SocketAutoResponse;

export type ScopeOptions = AppOptions & Access;

type Opened = {
  server: ReturnType<typeof createServer>;
  sse: ReturnType<typeof createSseHub>;
};

const connectionOf = (socket: ServerSocket): Connection => ({
  send(data) {
    try {
      socket.send(data);
    } catch {
      // Already closing: the client catches up from its cursor.
    }
  },
  close(code) {
    try {
      socket.close(code);
    } catch {
      // Already closed.
    }
  },
  load: () => (socket.deserializeAttachment() as ConnectionState | null) ?? undefined,
  save: (state) => socket.serializeAttachment(state),
});

/** The Durable Object class of one scope, as the runtime calls it. */
export type ScopeClass = new (
  ctx: DurableObjectState,
) => {
  /** Creates the tables on first use. */
  open(): Opened;
  fetch(request: Request): Promise<Response>;
  webSocketMessage(socket: ServerSocket, data: string | ArrayBuffer): void;
  webSocketClose(socket: ServerSocket): void;
  alarm(): void;
};

/** Builds the Durable Object class that serves one scope. Export it from the Worker. */
export function pwduckScope(options: ScopeOptions): ScopeClass {
  const { auth, scopes, onError = console.error, ...app } = options;

  return class PwduckScope {
    #ctx: DurableObjectState;
    #opened: Opened | undefined;
    #alarm: number | undefined;

    constructor(ctx: DurableObjectState) {
      this.#ctx = ctx;
      // Answered by the runtime, so heartbeats do not wake a hibernated object.
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(encode({ type: "ping" }), encode({ type: "pong" })),
      );
    }

    /** Creates the tables on first use, so a refused request leaves nothing stored. */
    open(): Opened {
      if (this.#opened) return this.#opened;
      const ctx = this.#ctx;
      const server = createServer({
        ...app,
        storage: sqlStorage({
          all: (sql, ...params) => ctx.storage.sql.exec(sql, ...params).toArray(),
          transaction: (work) => ctx.storage.transactionSync(work),
        }),
        connections: () => [...ctx.getWebSockets().map(connectionOf), ...sse.connections()],
        requireIdentity: auth !== "none",
        onError,
      });
      // Streams live in memory, so an object serving one does not hibernate.
      const sse = createSseHub({
        receive: (connection, data) => {
          server.receive(connection, data);
          this.#schedule();
        },
      });
      this.#opened = { server, sse };
      return this.#opened;
    }

    async fetch(request: Request): Promise<Response> {
      const path = parseSyncPath(new URL(request.url).pathname);
      if (!path || !scopes.includes(path.scope)) return new Response(null, { status: 404 });
      const handled = await handleSync(request, auth, {
        exists: () =>
          this.#ctx.storage.sql
            .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'")
            .toArray().length > 0,
        open: () => this.open(),
      });
      if ("response" in handled) return handled.response;
      // Creates the scope before the first frame, so `exists` is true from here on.
      this.open();
      const { 0: client, 1: server } = new WebSocketPair();
      this.#ctx.acceptWebSocket(server);
      server.serializeAttachment(handled.websocket);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    webSocketMessage(socket: ServerSocket, data: string | ArrayBuffer) {
      if (typeof data !== "string") return socket.close(CLOSE.invalidFrame);
      if (data.length > MAX_FRAME_BYTES) return socket.close(1009);
      try {
        this.open().server.receive(connectionOf(socket), data);
        this.#schedule();
      } catch (error) {
        // Storage failed: nothing was acked, so the client resends after reconnecting.
        onError(error);
        socket.close(1011);
      }
    }

    webSocketClose(socket: ServerSocket) {
      try {
        socket.close(1000);
      } catch {
        // The runtime may have completed the handshake already.
      }
    }

    alarm() {
      this.#alarm = undefined;
      this.#schedule();
    }

    /** An alarm, not a timer: it fires even if the object hibernated meanwhile. */
    #schedule() {
      const next = this.open().server.tick();
      if (next === undefined || next === this.#alarm) return;
      this.#alarm = next;
      this.#ctx.storage.setAlarm(next);
    }
  };
}

/**
 * Sends `/sync/<scope>` requests to that scope's object. Undefined for any other path. A scope
 * that is not declared never reaches the namespace.
 */
export function routeSync(request: Request, namespace: DurableObjectNamespace, scopes: string[]) {
  const path = parseSyncPath(new URL(request.url).pathname);
  if (!path) return;
  if (!scopes.includes(path.scope)) return Promise.resolve(new Response(null, { status: 404 }));
  const stub = namespace.get(namespace.idFromName(path.scope));
  return stub.fetch(request as never) as unknown as Promise<Response>;
}
