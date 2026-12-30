import "fake-indexeddb/auto";
import {
  CLOSE,
  type ClientFrame,
  decodeClientFrame,
  encode,
  type ServerFrame,
} from "@pwduck/protocol";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openStore, type SyncOptions, startSync, type Transport } from "./index.ts";

class FakeTransport implements Transport {
  sent: ClientFrame[] = [];
  closed = false;
  message: (data: string) => void = () => {};
  drop: (code: number) => void = () => {};
  refuse: boolean;
  constructor(refuse: boolean) {
    this.refuse = refuse;
  }
  connect() {
    return this.refuse ? Promise.reject(new Error("refused")) : Promise.resolve();
  }
  send(data: string) {
    this.sent.push(decodeClientFrame(data));
  }
  onMessage(listener: (data: string) => void) {
    this.message = listener;
  }
  onClose(listener: (code: number) => void) {
    this.drop = listener;
  }
  close() {
    this.closed = true;
  }
  receive(frame: ServerFrame) {
    this.message(encode(frame));
  }
  commands() {
    return this.sent.flatMap((f) => (f.type === "command" ? [f.name] : []));
  }
  hello() {
    return this.sent.find((f) => f.type === "hello");
  }
}

let databases = 0;
let refuse = false;
let links: FakeTransport[] = [];
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearTimeout", "clearInterval"] });
  refuse = false;
  links = [];
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

async function start(options: Partial<SyncOptions> = {}) {
  const store = await openStore(`sync-${databases++}`);
  const sync = startSync({
    store,
    appVersion: "v1",
    transport: () => {
      const link = new FakeTransport(refuse);
      links.push(link);
      return link;
    },
    random: () => 1,
    heartbeatMs: 60_000,
    ...options,
  });
  stop = sync.stop;
  return { store, sync };
}

const until = (check: () => void) => vi.waitFor(check, { interval: 1 });
const link = () => links.at(-1) as FakeTransport;
const idle = () => new Promise((resolve) => setImmediate(resolve));
const greeted = () => until(() => expect(link().hello()).toBeDefined());
const ack = (index: number): ServerFrame => {
  const commands = link().sent.filter((f) => f.type === "command");
  return { type: "ack", id: commands[index]?.id as string, status: "applied", seq: index + 1 };
};

test("says hello, then sends in order within the window", async () => {
  const { store } = await start({ window: 2 });
  await store.enqueue("a", 1);
  await store.enqueue("b", 2, 5);
  await greeted();
  expect(link().hello()).toMatchObject({ clientId: store.clientId, cursor: 0, pending: 2 });
  expect(link().commands()).toEqual([]);

  link().receive({ type: "welcome", mode: "resume" });
  await until(() => expect(link().commands()).toEqual(["a", "b"]));
  await store.enqueue("c", 3);
  for (let i = 0; i < 20; i++) await idle();
  expect(link().commands()).toEqual(["a", "b"]);

  link().receive(ack(0));
  await until(() => expect(link().commands()).toEqual(["a", "b", "c"]));
});

test("after a reconnect resumes from the cursor and resends what was not acked", async () => {
  const { store } = await start();
  await store.enqueue("a", 1);
  await store.enqueue("b", 2);
  await greeted();
  link().receive({ type: "welcome", mode: "resume" });
  await until(() => expect(link().commands()).toEqual(["a", "b"]));
  link().receive({ type: "patch", seq: 1, changes: [{ op: "put", key: "k", value: 1 }] });
  link().receive(ack(0));
  await until(async () => expect(await store.actions()).toHaveLength(1));

  link().drop(1006);
  await vi.advanceTimersByTimeAsync(500);
  await greeted();
  expect(links).toHaveLength(2);
  expect(link().hello()).toMatchObject({ cursor: 1, pending: 1 });
  link().receive({ type: "welcome", mode: "resume" });
  await until(() => expect(link().commands()).toEqual(["b"]));
  expect(await store.actions()).toMatchObject([{ name: "b", attempts: 2 }]);
});

test("drops a silent connection and keeps one that answers", async () => {
  await start({ heartbeatMs: 1000 });
  await greeted();
  await vi.advanceTimersByTimeAsync(1000);
  expect(link().sent.at(-1)).toEqual({ type: "ping" });
  link().receive({ type: "pong" });
  await vi.advanceTimersByTimeAsync(1000);
  expect(link().closed).toBe(false);

  await vi.advanceTimersByTimeAsync(1000);
  expect(links[0]?.closed).toBe(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(links).toHaveLength(2);
});

test("backoff grows, is capped, resets after a welcome and can be skipped", async () => {
  refuse = true;
  const onStatus = vi.fn();
  const { sync } = await start({ retryMs: 100, maxRetryMs: 400, onStatus });
  for (const [delay, attempts] of [
    [100, 2],
    [200, 3],
    [400, 4],
    [400, 5],
  ] as const) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(links).toHaveLength(attempts - 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(links).toHaveLength(attempts);
  }

  refuse = false;
  sync.wake();
  expect(links).toHaveLength(6);
  sync.wake();
  expect(links).toHaveLength(6);
  await greeted();
  link().receive({ type: "welcome", mode: "snapshot" });
  link().receive({ type: "snapshot", seq: 0, entries: [] });
  await until(() => expect(onStatus).toHaveBeenLastCalledWith("online"));
  link().drop(1006);
  await vi.advanceTimersByTimeAsync(100);
  expect(links).toHaveLength(7);
});

test("answers ping and reauth, reports updates and drops on a bad frame", async () => {
  const onAppUpdate = vi.fn();
  const onError = vi.fn();
  let tickets = 0;
  await start({ onAppUpdate, onError, ticket: async () => `t${++tickets}` });
  await greeted();
  expect(link().hello()).toMatchObject({ ticket: "t1" });

  link().receive({ type: "ping" });
  link().receive({ type: "appUpdate", appVersion: "v2" });
  link().receive({ type: "reauth", expiresAt: 1 });
  await until(() => expect(link().sent).toContainEqual({ type: "auth", ticket: "t2" }));
  expect(link().sent).toContainEqual({ type: "pong" });
  expect(onAppUpdate).toHaveBeenCalledWith("v2");

  link().message("nonsense");
  await until(() => expect(link().closed).toBe(true));
  expect(onError).toHaveBeenCalledOnce();
});

test.each([CLOSE.revoked, CLOSE.unsupportedVersion])(
  "close code %i stops for good",
  async (code) => {
    const onStatus = vi.fn();
    const { sync } = await start({ onStatus });
    link().drop(code);
    await vi.advanceTimersByTimeAsync(60_000);
    sync.wake();
    sync.stop();
    expect(links).toHaveLength(1);
    expect(onStatus.mock.calls.at(-1)).toEqual(["stopped", code]);
  },
);

test("stop ends for good, even when closing reports at once", async () => {
  // The SSE transport calls its close listener from inside `close`.
  const { sync } = await start({
    transport: () => {
      const link = new FakeTransport(false);
      link.close = () => link.drop(1000);
      links.push(link);
      return link;
    },
  });
  await greeted();
  sync.stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(links).toHaveLength(1);
});

const put = (key: string) => ({ key, value: key });

test("a snapshot in parts reaches the store at once, and only then is it online", async () => {
  const onStatus = vi.fn();
  const { store } = await start({ onStatus });
  await store.apply({ type: "snapshot", seq: 1, entries: [put("old")] });
  await greeted();
  expect(link().hello()).toMatchObject({ parts: true });
  link().receive({ type: "welcome", mode: "snapshot" });
  link().receive({ type: "snapshot", seq: 9, entries: [put("a")], more: true });
  for (let i = 0; i < 20; i++) await idle();
  expect(await store.list()).toEqual([put("old")]);
  expect(await store.cursor()).toBe(1);
  expect(onStatus).not.toHaveBeenCalledWith("online");

  link().receive({ type: "snapshot", seq: 9, entries: [put("b")] });
  await until(() => expect(onStatus).toHaveBeenLastCalledWith("online"));
  expect(await store.list()).toEqual([put("a"), put("b")]);
  expect(await store.cursor()).toBe(9);
});

test("the parts of a cut load are dropped, not mixed with the next one", async () => {
  const { store } = await start();
  await greeted();
  link().receive({ type: "welcome", mode: "snapshot" });
  link().receive({ type: "snapshot", seq: 4, entries: [put("gone")], more: true });
  for (let i = 0; i < 20; i++) await idle();
  link().drop(1006);
  expect(await store.list()).toEqual([]);

  await vi.advanceTimersByTimeAsync(500);
  await greeted();
  expect(link().hello()).toMatchObject({ cursor: 0 });
  link().receive({ type: "welcome", mode: "snapshot" });
  link().receive({ type: "snapshot", seq: 6, entries: [put("a")] });
  await until(async () => expect(await store.cursor()).toBe(6));
  expect(await store.list()).toEqual([put("a")]);
});

test("parts of different states drop the connection", async () => {
  const onError = vi.fn();
  const { store } = await start({ onError });
  await greeted();
  link().receive({ type: "welcome", mode: "snapshot" });
  link().receive({ type: "snapshot", seq: 4, entries: [put("a")], more: true });
  link().receive({ type: "snapshot", seq: 5, entries: [put("b")] });
  await until(() => expect(links[0]?.closed).toBe(true));
  expect(onError).toHaveBeenCalled();
  expect(await store.list()).toEqual([]);
});
