/** One instance per connection attempt. */
export interface Transport {
  /** Resolves once frames can be sent. */
  connect(): Promise<void>;
  /** Dropped silently when not connected: the outbox resends after reconnecting. */
  send(data: string): void;
  onMessage(listener: (data: string) => void): void;
  onClose(listener: (code: number) => void): void;
  close(): void;
}

export class WebSocketTransport implements Transport {
  #url: string;
  #socket: WebSocket | undefined;
  #message: (data: string) => void = () => {};
  #closed: (code: number) => void = () => {};

  constructor(url: string) {
    this.#url = url;
  }

  connect() {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(this.#url);
      this.#socket = socket;
      socket.onopen = () => resolve();
      socket.onmessage = (event) => {
        if (typeof event.data === "string") this.#message(event.data);
      };
      socket.onclose = (event) => {
        // The close code first: the rejection alone would lose it.
        this.#closed(event.code);
        reject(new Error(`closed with ${event.code}`));
      };
    });
  }

  send(data: string) {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(data);
  }

  onMessage(listener: (data: string) => void) {
    this.#message = listener;
  }

  onClose(listener: (code: number) => void) {
    this.#closed = listener;
  }

  close() {
    this.#socket?.close();
  }
}

/**
 * Server to client over an event stream, client to server as POSTs, one at a time to keep order.
 * Uses fetch and not EventSource, whose own reconnection would fight the sync loop.
 */
export class SseTransport implements Transport {
  #url: string;
  #abort = new AbortController();
  #id = "";
  #posts = Promise.resolve();
  #message: (data: string) => void = () => {};
  #closed: (code: number) => void = () => {};

  constructor(url: string) {
    this.#url = url;
  }

  connect() {
    return new Promise<void>((resolve, reject) => {
      this.#read(resolve)
        .catch(() => 1006)
        .then((code) => {
          this.#end(code);
          reject(new Error(`closed with ${code}`));
        });
    });
  }

  /** Runs for as long as the stream lives and resolves with the close code. */
  async #read(opened: () => void) {
    const response = await fetch(this.#url, {
      headers: { accept: "text/event-stream" },
      signal: this.#abort.signal,
    });
    if (!response.ok || !response.body) return 1006;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return 1006;
      const blocks = (buffer + value).split("\n\n");
      buffer = blocks.pop() as string;
      for (const block of blocks) {
        const event = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data === undefined) continue;
        if (event === "close") return Number(data);
        if (event === "open") {
          this.#id = data;
          opened();
        } else this.#message(data);
      }
    }
  }

  send(data: string) {
    if (!this.#id || this.#abort.signal.aborted) return;
    this.#posts = this.#posts.then(async () => {
      try {
        const url = new URL(this.#url);
        url.searchParams.set("conn", this.#id);
        const response = await fetch(url, {
          method: "POST",
          body: data,
          signal: this.#abort.signal,
        });
        if (!response.ok) this.#end(1006);
      } catch {
        this.#end(1006);
      }
    });
  }

  onMessage(listener: (data: string) => void) {
    this.#message = listener;
  }

  onClose(listener: (code: number) => void) {
    this.#closed = listener;
  }

  close() {
    this.#end(1000);
  }

  #end(code: number) {
    if (this.#abort.signal.aborted) return;
    this.#abort.abort();
    this.#closed(code);
  }
}

/** Tries `primary` on every attempt and uses `secondary` when it cannot connect. */
export function withFallback(
  primary: () => Transport,
  secondary: () => Transport,
  timeoutMs = 10_000,
): () => Transport {
  return () => {
    let active: Transport;
    let cancelled = false;
    let message: (data: string) => void = () => {};
    let closed: (code: number) => void = () => {};

    async function attempt(create: () => Transport) {
      const transport = create();
      active = transport;
      let open = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      transport.onMessage((data) => message(data));
      // A failed attempt is not a closed connection.
      transport.onClose((code) => {
        if (open) closed(code);
      });
      try {
        await Promise.race([
          transport.connect(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("connect timed out")), timeoutMs);
          }),
        ]);
        open = true;
      } catch (error) {
        transport.close();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }

    return {
      connect: () =>
        attempt(primary).catch((error) => {
          if (cancelled) throw error;
          return attempt(secondary);
        }),
      send: (data) => active?.send(data),
      onMessage(listener) {
        message = listener;
      },
      onClose(listener) {
        closed = listener;
      },
      close() {
        cancelled = true;
        active?.close();
      },
    };
  };
}

/**
 * A `ticket` source for `startSync`: asks `<url>/ticket` over authenticated HTTP. `url` is the
 * http(s) address of the scope.
 */
export function httpTicket(url: string, headers: () => Record<string, string> = () => ({})) {
  return async () => {
    const response = await fetch(`${url}/ticket`, {
      method: "POST",
      credentials: "include",
      headers: headers(),
    });
    if (!response.ok) throw new Error(`ticket refused with ${response.status}`);
    return ((await response.json()) as { ticket: string }).ticket;
  };
}
