import {
  CLOSE,
  type ClientFrame,
  decodeServerFrame,
  type Entry,
  encode,
  PROTOCOL_VERSION,
} from "@pwduck/protocol";
import type { ClientStore } from "./store.ts";
import type { Transport } from "./transport.ts";

export type SyncStatus = "connecting" | "online" | "offline" | "stopped";

export type SyncOptions = {
  store: ClientStore;
  /** Called once per connection attempt. */
  transport: () => Transport;
  appVersion: string;
  /** For servers on another origin: a short lived, single use ticket. */
  ticket?: () => Promise<string>;
  /** Commands allowed in flight. */
  window?: number;
  heartbeatMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
  /** `code` is set when the status is `stopped` by the server. */
  onStatus?: (status: SyncStatus, code?: number) => void;
  onAppUpdate?: (appVersion: string) => void;
  onError?: (error: unknown) => void;
};

type Session = {
  transport: Transport;
  inflight: Set<string>;
  ready: boolean;
  heard: boolean;
  /** Parts of a snapshot so far. They reach the store together, or not at all. */
  snapshot?: { seq: number; entries: Entry[] };
  heartbeat?: ReturnType<typeof setInterval>;
};

export function startSync(options: SyncOptions) {
  const { store, window = 32, heartbeatMs = 25_000, random = Math.random } = options;
  const { retryMs = 500, maxRetryMs = 30_000 } = options;

  let current: Session | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let stopped = false;
  let flushScheduled = false;
  // Frames and store writes are handled one at a time, in arrival order.
  let queue = Promise.resolve();

  const send = (session: Session, frame: ClientFrame) => session.transport.send(encode(frame));

  function run(task: (session: Session) => Promise<void>, session = current) {
    queue = queue
      .then(async () => {
        if (session && session === current) await task(session);
      })
      .catch((error) => {
        options.onError?.(error);
        if (session) drop(session);
      });
  }

  function requestFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    queue = queue.then(() => {
      flushScheduled = false;
      run(flush);
    });
  }

  async function flush(session: Session) {
    if (!session.ready) return;
    for (const action of await store.unacked()) {
      if (session.inflight.size >= window) return;
      if (session.inflight.has(action.id)) continue;
      session.inflight.add(action.id);
      send(session, {
        type: "command",
        id: action.id,
        name: action.name,
        args: action.args,
        clientTime: action.createdAt,
        ...(action.expectedVersion === undefined
          ? {}
          : { expectedVersion: action.expectedVersion }),
      });
      await store.markSent(action.id);
    }
  }

  async function hello(session: Session) {
    const ticket = await options.ticket?.();
    send(session, {
      type: "hello",
      clientId: store.clientId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: options.appVersion,
      cursor: await store.cursor(),
      pending: (await store.unacked()).length,
      parts: true,
      ...(ticket === undefined ? {} : { ticket }),
    });
  }

  /** Connected, with the whole state in the store. */
  function caughtUp() {
    failures = 0;
    options.onStatus?.("online");
  }

  async function receive(session: Session, data: string) {
    const frame = decodeServerFrame(data);
    switch (frame.type) {
      case "welcome":
        session.ready = true;
        // With a snapshot on the way, what the store holds is still the state of before.
        if (frame.mode === "resume") caughtUp();
        requestFlush();
        break;
      case "ack":
        session.inflight.delete(frame.id);
        await store.settle(frame);
        break;
      case "patch":
        await store.apply(frame);
        break;
      case "snapshot": {
        const loading = session.snapshot ?? { seq: frame.seq, entries: [] };
        if (frame.seq !== loading.seq) throw new Error("snapshot parts of different states");
        for (const entry of frame.entries) loading.entries.push(entry);
        if (frame.more) {
          session.snapshot = loading;
          break;
        }
        delete session.snapshot;
        await store.apply({ type: "snapshot", seq: loading.seq, entries: loading.entries });
        caughtUp();
        break;
      }
      case "ping":
        send(session, { type: "pong" });
        break;
      case "appUpdate":
        options.onAppUpdate?.(frame.appVersion);
        break;
      case "reauth":
        // Not awaited: fetching a ticket must not hold back incoming frames.
        options
          .ticket?.()
          .then((ticket) => send(session, { type: "auth", ticket }))
          .catch((error) => options.onError?.(error));
        break;
    }
  }

  function connect() {
    clearTimeout(retry);
    retry = undefined;
    const session: Session = {
      transport: options.transport(),
      inflight: new Set(),
      ready: false,
      heard: true,
    };
    current = session;
    options.onStatus?.("connecting");
    session.transport.onMessage((data) => {
      session.heard = true;
      run((s) => receive(s, data), session);
    });
    session.transport.onClose((code) => drop(session, code));
    session.heartbeat = setInterval(() => {
      if (!session.heard) return drop(session);
      session.heard = false;
      send(session, { type: "ping" });
    }, heartbeatMs);
    session.transport.connect().then(
      () => run(hello, session),
      () => drop(session),
    );
  }

  function drop(session: Session, code?: number) {
    if (session !== current) return;
    current = undefined;
    clearInterval(session.heartbeat);
    session.transport.close();
    if (code === CLOSE.unsupportedVersion || code === CLOSE.revoked) {
      stop(code);
      return;
    }
    options.onStatus?.("offline");
    const delay = Math.min(maxRetryMs, retryMs * 2 ** failures++);
    retry = setTimeout(connect, delay / 2 + (random() * delay) / 2);
  }

  /** Skips the backoff wait, for when the network or the app comes back. */
  function wake() {
    if (retry !== undefined) connect();
  }

  function stop(code?: number) {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    unwatch();
    globalThis.removeEventListener?.("online", wake);
    globalThis.document?.removeEventListener("visibilitychange", wake);
    clearTimeout(retry);
    retry = undefined;
    const session = current;
    // Forgotten first: a transport may report the close from inside `close`, and that must not
    // count as a drop to reconnect from.
    current = undefined;
    if (session) {
      clearInterval(session.heartbeat);
      session.transport.close();
    }
    options.onStatus?.("stopped", code);
  }

  const unsubscribe = store.subscribe(requestFlush);
  const unwatch = store.onOutdated(() => stop());
  globalThis.addEventListener?.("online", wake);
  globalThis.document?.addEventListener("visibilitychange", wake);
  connect();

  return { wake, stop: () => stop() };
}
