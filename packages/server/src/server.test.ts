import {
  CLOSE,
  type ClientFrame,
  decodeServerFrame,
  encode,
  type ServerFrame,
} from "@pwduck/protocol";
import { expect, test, vi } from "vitest";
import {
  type Connection,
  type ConnectionState,
  createServer,
  type Mutator,
  memoryStorage,
  Rejection,
  type ServerOptions,
} from "./index.ts";

const mutators: Record<string, Mutator> = {
  add(context, args) {
    if (typeof args !== "string") throw new Rejection("expected text");
    context.put(`item/${args}`, { by: context.clientId });
  },
  edit(context, args) {
    const item = context.get("note") as { version: number } | undefined;
    context.checkVersion(item?.version ?? 0);
    context.put("note", { text: args, version: (item?.version ?? 0) + 1 });
  },
  nothing() {},
  overlay(context) {
    context.put("x/1", 1);
    context.put("x/2", 2);
    context.delete("item/a");
    context.put("seen", {
      list: context.list().map((e) => e.key),
      x: context.list("x/").length,
      one: context.get("x/1") ?? null,
      gone: context.get("item/a") ?? null,
    });
  },
  partial(context) {
    context.put("half", 1);
    throw new Rejection("");
  },
  bug(context) {
    context.put("half", 1);
    throw new TypeError("boom");
  },
};

function setup(options: Partial<ServerOptions> = {}) {
  const storage = memoryStorage();
  const open: ReturnType<typeof connect>[] = [];
  const server = createServer({ storage, mutators, connections: () => open, ...options });

  function connect() {
    let session: ConnectionState | undefined;
    const inbox: ServerFrame[] = [];
    const connection = {
      inbox,
      closed: undefined as number | undefined,
      send: (data: string) => void inbox.push(decodeServerFrame(data)),
      close(code: number) {
        connection.closed = code;
      },
      load: () => session,
      save: (next: ConnectionState) => {
        session = next;
      },
    } satisfies Connection & Record<string, unknown>;
    return connection;
  }

  const say = (connection: Connection, frame: ClientFrame) =>
    server.receive(connection, encode(frame));

  function join(cursor = 0, appVersion = "v1", protocolVersion = 1, parts?: boolean) {
    const connection = connect();
    open.push(connection);
    say(connection, {
      type: "hello",
      clientId: `c${open.length}`,
      protocolVersion,
      appVersion,
      cursor,
      pending: 0,
      ...(parts === undefined ? {} : { parts }),
    });
    return connection;
  }

  let ids = 0;
  const command = (name: string, args: unknown = null, extra = {}): ClientFrame => ({
    type: "command",
    id: `id${++ids}`,
    name,
    args: args as string,
    clientTime: 0,
    ...extra,
  });

  return { storage, server, connect, say, join, command };
}

const lastAck = (connection: { inbox: ServerFrame[] }) =>
  connection.inbox.findLast((f) => f.type === "ack");

test("applies once, however often the command is sent", () => {
  const { storage, say, join, command } = setup();
  const a = join();
  const b = join();
  a.inbox.length = b.inbox.length = 0;
  const add = command("add", "a");
  say(a, add);
  say(a, add);

  const ack = { type: "ack", id: "id1", status: "applied", seq: 1 };
  const patch = {
    type: "patch",
    seq: 1,
    changes: [{ op: "put", key: "item/a", value: { by: "c1" } }],
  };
  expect(a.inbox).toEqual([patch, ack, ack]);
  expect(b.inbox).toEqual([patch]);
  expect(storage.seq()).toBe(1);
});

test("a rejected command changes nothing and says why", () => {
  const onError = vi.fn();
  const { storage, say, join, command } = setup({ onError });
  const a = join();
  for (const [name, args, reason] of [
    ["add", 1, "expected text"],
    ["partial", null, "rejected"],
    ["bug", null, "internal_error"],
    ["missing", null, "unknown_command"],
    ["toString", null, "unknown_command"],
  ] as const) {
    say(a, command(name, args));
    expect(lastAck(a)).toMatchObject({ status: "rejected", reason });
  }
  expect([storage.seq(), storage.list("")]).toEqual([0, []]);
  expect(a.inbox.some((f) => f.type === "patch")).toBe(false);
  expect(onError).toHaveBeenCalledOnce();
});

test("checks the expected version against the state at apply time", () => {
  const { say, join, command } = setup();
  const a = join();
  say(a, command("edit", "one", { expectedVersion: 0 }));
  say(a, command("edit", "two", { expectedVersion: 0 }));
  expect(lastAck(a)).toMatchObject({ status: "rejected", reason: "version_conflict" });
  say(a, command("edit", "two"));
  expect(lastAck(a)).toMatchObject({ status: "applied", seq: 2 });
});

test("a mutator reads its own writes", () => {
  const { storage, say, join, command } = setup();
  const a = join();
  say(a, command("add", "a"));
  say(a, command("add", "b"));
  say(a, command("overlay"));
  expect(storage.get("seen")).toEqual({ list: ["item/b", "x/1", "x/2"], x: 2, one: 1, gone: null });
});

test("catches up from the cursor, or sends a snapshot when it cannot", () => {
  const { say, join, command } = setup({ keepChanges: 2, appVersion: "v2" });
  const a = join();
  expect(a.inbox.slice(0, 2)).toEqual([
    { type: "welcome", mode: "snapshot" },
    { type: "snapshot", seq: 0, entries: [] },
  ]);
  for (const item of ["a", "b", "c"]) say(a, command("add", item));
  say(a, command("nothing"));

  const behind = join(2, "v2");
  expect(behind.inbox).toMatchObject([
    { type: "welcome", mode: "resume" },
    { type: "patch", seq: 3 },
    { type: "patch", seq: 4, changes: [] },
  ]);
  expect(join(4, "v2").inbox).toEqual([{ type: "welcome", mode: "resume" }]);
  for (const cursor of [0, 1, 99]) {
    expect(join(cursor).inbox).toMatchObject([
      { type: "welcome", mode: "snapshot" },
      { type: "snapshot", seq: 4 },
      { type: "appUpdate", appVersion: "v2" },
    ]);
  }
});

test("splits a snapshot by size, only for a client that takes parts", () => {
  const { say, join, command } = setup({ snapshotPartSize: 80 });
  const a = join();
  const big = "x".repeat(100);
  for (const item of ["a", "b", big, "z"]) say(a, command("add", item));

  const snapshots = (parts?: boolean) =>
    join(0, "v1", 1, parts).inbox.flatMap((frame) =>
      frame.type === "snapshot"
        ? [{ keys: frame.entries.map((entry) => entry.key.slice(5, 6)), more: frame.more }]
        : [],
    );
  // Two small ones fit together, and one larger than the limit goes alone.
  expect(snapshots(true)).toEqual([
    { keys: ["a", "b"], more: true },
    { keys: ["x"], more: true },
    { keys: ["z"], more: undefined },
  ]);
  expect(snapshots()).toEqual([{ keys: ["a", "b", "x", "z"], more: undefined }]);
  expect(setup().join(0, "v1", 1, true).inbox[1]).toEqual({
    type: "snapshot",
    seq: 0,
    entries: [],
  });
});

test("forgets old command ids", () => {
  let time = 0;
  const { storage, say, join, command } = setup({ now: () => time, keepCommandsMs: 10 });
  const a = join();
  say(a, command("add", "a"));
  time = 11;
  say(a, command("add", "b"));
  expect(storage.processed("id1")).toBeUndefined();
  expect(storage.processed("id2")).toBeDefined();
});

test("refuses bad frames, unknown versions and commands before hello", () => {
  const { server, connect, say, join, command } = setup();
  const garbage = connect();
  server.receive(garbage, "{");
  expect(garbage.closed).toBe(CLOSE.invalidFrame);

  const early = connect();
  say(early, command("add", "a"));
  expect(early.closed).toBe(CLOSE.invalidFrame);
  expect(early.inbox).toEqual([]);

  const old = join(0, "v1", 99);
  expect([old.closed, old.inbox]).toEqual([CLOSE.unsupportedVersion, []]);

  const a = join();
  a.inbox.length = 0;
  say(a, { type: "ping" });
  say(a, { type: "pong" });
  expect(a.inbox).toEqual([{ type: "pong" }]);
});

test("imports no platform module", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const folder = new URL(".", import.meta.url);
  const sources = readdirSync(folder).filter((f) => !/(\.test|^testing)\.ts$/.test(f));
  for (const file of sources) {
    const imports = readFileSync(new URL(file, folder), "utf8").matchAll(/from "([^"]+)"/g);
    for (const [, from] of imports) expect(from).toMatch(/^(@pwduck\/protocol$|\.)/);
  }
});
