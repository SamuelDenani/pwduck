import type { Connection, ConnectionState } from "./server.ts";

export type SseOptions = {
  receive: (connection: Connection, data: string) => void;
  /** Streams with no frame from the client for longer than this are ended. It pings every 25 s. */
  idleMs?: number;
  /** Comment lines that stop proxies from timing out a quiet response. */
  keepaliveMs?: number;
};

type Stream = { connection: Connection; touch: () => void; end: () => void };

/**
 * The fallback for networks that break WebSocket: frames go down an event stream and up as POSTs
 * that name the stream. Uses only web standard APIs.
 */
export function createSseHub(options: SseOptions) {
  const { idleMs = 60_000, keepaliveMs = 15_000 } = options;
  const streams = new Map<string, Stream>();
  const encoder = new TextEncoder();

  function open(initial?: ConnectionState): Response {
    const id = crypto.randomUUID();
    let state = initial;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let keepalive: ReturnType<typeof setInterval>;
    let idle: ReturnType<typeof setTimeout>;

    function end() {
      if (!streams.delete(id)) return;
      clearInterval(keepalive);
      clearTimeout(idle);
      try {
        controller.close();
      } catch {
        // The client cancelled it first.
      }
    }
    function write(text: string) {
      if (!streams.has(id)) return;
      controller.enqueue(encoder.encode(text));
    }
    function touch() {
      clearTimeout(idle);
      idle = setTimeout(end, idleMs);
    }
    const connection: Connection = {
      send: (data) => write(`data: ${data}\n\n`),
      close(code) {
        write(`event: close\ndata: ${code}\n\n`);
        end();
      },
      load: () => state,
      save: (next) => {
        state = next;
      },
    };

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        streams.set(id, { connection, touch, end });
        keepalive = setInterval(() => write(":\n\n"), keepaliveMs);
        touch();
        write(`event: open\ndata: ${id}\n\n`);
      },
      cancel: end,
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  /** 410 tells the client its stream is gone, so it reconnects. */
  function post(id: string, data: string): number {
    const stream = streams.get(id);
    if (!stream) return 410;
    stream.touch();
    options.receive(stream.connection, data);
    return 204;
  }

  return {
    open,
    post,
    connections: () => [...streams.values()].map((s) => s.connection),
    close() {
      for (const stream of streams.values()) stream.end();
    },
  };
}
