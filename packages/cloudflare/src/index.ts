import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as ServerSocket,
  WebSocketRequestResponsePair as SocketAutoResponse,
  WebSocketPair as SocketPair,
} from "@cloudflare/workers-types";
import { CLOSE, encode } from "@pwduck/protocol";
import {
  type AppOptions,
  type Auth,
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

export type ScopeOptions = AppOptions & { auth: Auth };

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

/** Builds the Durable Object class that serves one scope. Export it from the Worker. */
export function pwduckScope(options: ScopeOptions) {
  const { auth, onError = console.error, ...app } = options;

  return class PwduckScope {
    #ctx: DurableObjectState;
    #server: ReturnType<typeof createServer>;
    // Streams live in memory, so an object serving one does not hibernate.
    #sse: ReturnType<typeof createSseHub>;
    #alarm: number | undefined;

    constructor(ctx: DurableObjectState) {
      this.#ctx = ctx;
      // Answered by the runtime, so heartbeats do not wake a hibernated object.
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(encode({ type: "ping" }), encode({ type: "pong" })),
      );
      this.#server = createServer({
        ...app,
        storage: sqlStorage({
          all: (sql, ...params) => ctx.storage.sql.exec(sql, ...params).toArray(),
          transaction: (work) => ctx.storage.transactionSync(work),
        }),
        connections: () => [...ctx.getWebSockets().map(connectionOf), ...this.#sse.connections()],
        requireIdentity: auth !== "none",
        onError,
      });
      this.#sse = createSseHub({
        receive: (connection, data) => {
          this.#server.receive(connection, data);
          this.#schedule();
        },
      });
    }

    async fetch(request: Request): Promise<Response> {
      const handled = await handleSync(request, auth, this.#server, this.#sse);
      if ("response" in handled) return handled.response;
      const { 0: client, 1: server } = new WebSocketPair();
      this.#ctx.acceptWebSocket(server);
      server.serializeAttachment(handled.websocket);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    webSocketMessage(socket: ServerSocket, data: string | ArrayBuffer) {
      if (typeof data !== "string") return socket.close(CLOSE.invalidFrame);
      if (data.length > MAX_FRAME_BYTES) return socket.close(1009);
      try {
        this.#server.receive(connectionOf(socket), data);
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
      const next = this.#server.tick();
      if (next === undefined || next === this.#alarm) return;
      this.#alarm = next;
      this.#ctx.storage.setAlarm(next);
    }
  };
}

/** Sends `/sync/<scope>` requests to that scope's object. Undefined for any other path. */
export function routeSync(request: Request, namespace: DurableObjectNamespace) {
  const path = parseSyncPath(new URL(request.url).pathname);
  if (!path) return;
  const stub = namespace.get(namespace.idFromName(path.scope));
  return stub.fetch(request as never) as unknown as Promise<Response>;
}
