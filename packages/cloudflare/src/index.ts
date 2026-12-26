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
  type Connection,
  createServer,
  createSseHub,
  type Session,
  scopeFromPath,
  sqlStorage,
} from "@pwduck/server";

// Globals of the Workers runtime, typed without pulling its whole global scope into the repo.
declare const WebSocketPair: typeof SocketPair;
declare const WebSocketRequestResponsePair: typeof SocketAutoResponse;

const MAX_FRAME_BYTES = 1024 * 1024;

const connectionOf = (socket: ServerSocket): Connection => ({
  send(data) {
    try {
      socket.send(data);
    } catch {
      // Already closing: the client catches up from its cursor.
    }
  },
  close: (code) => socket.close(code),
  load: () => (socket.deserializeAttachment() as Session | null) ?? undefined,
  save: (session) => socket.serializeAttachment(session),
});

/** Builds the Durable Object class that serves one scope. Export it from the Worker. */
export function pwduckScope(options: AppOptions) {
  const { onError = console.error } = options;

  return class PwduckScope {
    #ctx: DurableObjectState;
    #server: ReturnType<typeof createServer>;
    // Streams live in memory, so an object serving one does not hibernate.
    #sse: ReturnType<typeof createSseHub>;

    constructor(ctx: DurableObjectState) {
      this.#ctx = ctx;
      // Answered by the runtime, so heartbeats do not wake a hibernated object.
      ctx.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(encode({ type: "ping" }), encode({ type: "pong" })),
      );
      this.#server = createServer({
        ...options,
        storage: sqlStorage({
          all: (sql, ...params) => ctx.storage.sql.exec(sql, ...params).toArray(),
          transaction: (work) => ctx.storage.transactionSync(work),
        }),
        connections: () => [...ctx.getWebSockets().map(connectionOf), ...this.#sse.connections()],
        onError,
      });
      this.#sse = createSseHub({ receive: this.#server.receive });
    }

    async fetch(request: Request): Promise<Response> {
      if (request.headers.get("Upgrade") !== "websocket") return this.#fallback(request);
      const { 0: client, 1: server } = new WebSocketPair();
      this.#ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    /** The SSE fallback: GET opens the stream, POST sends a frame on it. */
    async #fallback(request: Request) {
      if (request.method === "GET" && request.headers.get("accept") === "text/event-stream") {
        return this.#sse.open();
      }
      if (request.method !== "POST") return new Response(null, { status: 426 });
      const data = await request.text();
      if (data.length > MAX_FRAME_BYTES) return new Response(null, { status: 413 });
      const id = new URL(request.url).searchParams.get("conn") ?? "";
      return new Response(null, { status: this.#sse.post(id, data) });
    }

    webSocketMessage(socket: ServerSocket, data: string | ArrayBuffer) {
      if (typeof data !== "string") return socket.close(CLOSE.invalidFrame);
      if (data.length > MAX_FRAME_BYTES) return socket.close(1009);
      try {
        this.#server.receive(connectionOf(socket), data);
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
  };
}

/** Sends `/sync/<scope>` to that scope's object. Undefined for any other path. */
export function routeSync(request: Request, namespace: DurableObjectNamespace) {
  const scope = scopeFromPath(new URL(request.url).pathname);
  if (!scope) return;
  const stub = namespace.get(namespace.idFromName(scope));
  return stub.fetch(request as never) as unknown as Promise<Response>;
}
