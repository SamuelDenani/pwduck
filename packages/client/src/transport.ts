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
