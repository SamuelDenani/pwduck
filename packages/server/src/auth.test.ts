import {
  CLOSE,
  type ClientFrame,
  decodeServerFrame,
  encode,
  type ServerFrame,
} from "@pwduck/protocol";
import { expect, test, vi } from "vitest";
import {
  type Auth,
  type Connection,
  type ConnectionState,
  createServer,
  createSseHub,
  handleSync,
  memoryStorage,
  parseSyncPath,
} from "./index.ts";

function setup() {
  const clock = { time: 1000 };
  const open: Connection[] = [];
  const server = createServer({
    storage: memoryStorage(),
    connections: () => open,
    mutators: {
      add: (context) => context.put("by", context.user),
      revoke: (context, id) => context.revoke(id as string),
    },
    requireIdentity: true,
    now: () => clock.time,
    reauthLeadMs: 100,
    ticketTtlMs: 50,
  });

  function connect(initial?: ConnectionState) {
    let state = initial;
    const connection = {
      inbox: [] as ServerFrame[],
      closed: undefined as number | undefined,
      send: (data: string) => void connection.inbox.push(decodeServerFrame(data)),
      close(code: number) {
        connection.closed ??= code;
      },
      load: () => state,
      save: (next: ConnectionState) => {
        state = next;
      },
    } satisfies Connection & Record<string, unknown>;
    open.push(connection);
    return connection;
  }

  const say = (connection: Connection, frame: ClientFrame) =>
    server.receive(connection, encode(frame));
  const hello = (connection: Connection, ticket?: string, clientId = "c") =>
    say(connection, {
      type: "hello",
      clientId,
      protocolVersion: 1,
      appVersion: "v",
      cursor: 0,
      pending: 0,
      ...(ticket === undefined ? {} : { ticket }),
    });
  const add = (connection: Connection) =>
    say(connection, { type: "command", id: "1", name: "add", args: null, clientTime: 0 });

  return { clock, server, connect, say, hello, add };
}

test("takes the identity from the handshake or from a single use ticket", () => {
  const { server, connect, hello, add, clock } = setup();
  const anonymous = connect();
  hello(anonymous);
  expect(anonymous.closed).toBe(CLOSE.unauthorized);

  const cookie = connect({ identity: { user: "ana", session: "s-ana" } });
  hello(cookie);
  add(cookie);
  expect(cookie.inbox).toContainEqual({
    type: "patch",
    seq: 1,
    changes: [{ op: "put", key: "by", value: "ana" }],
  });

  const { ticket } = server.issueTicket({ user: "bo", session: "s-bo" });
  const first = connect();
  hello(first, ticket, "bo-device");
  expect(first.closed).toBeUndefined();
  const second = connect({ identity: { user: "ana", session: "s-ana" } });
  hello(second, ticket);
  expect(second.closed).toBe(CLOSE.unauthorized);

  const late = server.issueTicket({ user: "bo", session: "s-bo" });
  clock.time += 50;
  const slow = connect();
  hello(slow, late.ticket);
  expect(slow.closed).toBe(CLOSE.unauthorized);
});

test("asks to renew once, accepts a ticket and closes what expired", () => {
  const { server, connect, say, hello, add, clock } = setup();
  expect(server.tick()).toBeUndefined();
  const link = connect({ identity: { user: "ana", session: "s-ana", expiresAt: 1300 } });
  const silent = connect({ identity: { user: "x", session: "s-x", expiresAt: 5000 } });
  expect(server.tick()).toBe(1300);
  hello(link);
  expect(server.tick()).toBe(1200);
  clock.time = 1200;
  expect(server.tick()).toBe(1300);
  server.tick();
  expect(link.inbox.filter((f) => f.type === "reauth")).toEqual([
    { type: "reauth", expiresAt: 1300 },
  ]);

  say(link, {
    type: "auth",
    ticket: server.issueTicket({ user: "ana", session: "s-ana", expiresAt: 2000 }).ticket,
  });
  expect(server.tick()).toBe(1900);
  clock.time = 2000;
  add(link);
  expect(link.closed).toBe(CLOSE.sessionExpired);
  expect(link.inbox.some((f) => f.type === "ack")).toBe(false);

  clock.time = 5000;
  server.tick();
  expect(silent.closed).toBe(CLOSE.sessionExpired);

  const stale = connect({ identity: { user: "ana", session: "s-ana", expiresAt: 1 } });
  hello(stale);
  expect(stale.closed).toBe(CLOSE.sessionExpired);
});

test("refuses a bad renewal", () => {
  const { connect, say, hello } = setup();
  const link = connect({ identity: { user: "ana", session: "s-ana" } });
  hello(link);
  say(link, { type: "auth", ticket: "nope" });
  expect(link.closed).toBe(CLOSE.unauthorized);
});

test("a revoked device is deaf and mute even before its socket finishes closing", () => {
  const { connect, say, hello, add } = setup();
  const admin = connect({ identity: { user: "ana", session: "admin" } });
  hello(admin, undefined, "desk");
  const phone = connect({ identity: { user: "ana", session: "phone" } });
  hello(phone, undefined, "phone");
  phone.inbox.length = 0;

  say(admin, { type: "command", id: "r", name: "revoke", args: "phone", clientTime: 0 });
  expect([phone.closed, phone.inbox]).toEqual([CLOSE.revoked, []]);
  // The fake socket stays open, as a real one does until the close handshake ends.
  add(phone);
  expect(admin.inbox.some((f) => f.type === "ack" && f.id === "1")).toBe(false);
});

test("revoking yourself still answers the command, and a renewal cannot switch person", () => {
  const { server, connect, say, hello } = setup();
  const desk = connect({ identity: { user: "ana", session: "desk" } });
  hello(desk, undefined, "desk");
  const { ticket } = server.issueTicket({ user: "bo", session: "s-bo" });
  say(desk, { type: "auth", ticket });
  expect(desk.closed).toBe(CLOSE.unauthorized);

  const own = connect({ identity: { user: "bo", session: "own" } });
  hello(own, undefined, "own");
  say(own, { type: "command", id: "me", name: "revoke", args: "own", clientTime: 0 });
  expect(own.inbox.slice(-2)).toMatchObject([{ type: "patch" }, { type: "ack" }]);
  expect(own.closed).toBe(CLOSE.revoked);
});

test("parses only the sync paths", () => {
  expect(parseSyncPath("/sync/gate")).toEqual({ scope: "gate", ticket: false });
  expect(parseSyncPath("/sync/gate/ticket")).toEqual({ scope: "gate", ticket: true });
  for (const path of ["/sync/", "/sync/a.b", "/sync/a/b", "/other", `/sync/${"a".repeat(65)}`]) {
    expect(parseSyncPath(path)).toBeNull();
  }
});

test("handles the HTTP side: origin, cookie, ticket and stream", async () => {
  const { server } = setup();
  const sse = createSseHub({ receive: () => {} });
  const authenticate = vi.fn((request: Request) =>
    request.headers.get("cookie") ? { user: "ana", session: "s-ana" } : undefined,
  );
  const auth: Auth = { authenticate, origins: ["https://app.example"] };
  let stored = true;
  const run = async (path: string, init: RequestInit = {}, open: Auth = auth) => {
    const request = new Request(`http://host${path}`, init);
    const handled = await handleSync(request, open, {
      exists: () => stored,
      open: () => ({ server, sse }),
    });
    return "response" in handled ? handled.response : handled.websocket;
  };
  // A scope with nothing stored issued no ticket, so without a login there is nothing to do.
  stored = false;
  expect(await run("/sync/a", { headers: { upgrade: "websocket" } })).toHaveProperty("status", 401);
  expect(await run("/sync/a?conn=x", { method: "POST" })).toHaveProperty("status", 410);
  stored = true;
  const cookie = { cookie: "s=1" };
  const upgrade = { ...cookie, upgrade: "websocket" };

  expect(await run("/nope")).toHaveProperty("status", 404);
  expect(await run("/sync/a", { headers: upgrade })).toEqual({
    identity: { user: "ana", session: "s-ana" },
  });
  expect(await run("/sync/a", { headers: { ...upgrade, origin: "http://host" } })).toHaveProperty(
    "identity",
  );
  // A listed origin gets in, but its cookie is not trusted: it needs a ticket.
  const cross = { ...upgrade, origin: "https://app.example" };
  expect(await run("/sync/a", { headers: cross })).toEqual({});
  for (const origin of ["https://evil.example", "null"]) {
    expect(await run("/sync/a", { headers: { ...upgrade, origin } })).toHaveProperty("status", 403);
  }
  expect(await run("/sync/a", { headers: { upgrade: "websocket" } })).toEqual({});
  expect(await run("/sync/a", { headers: { upgrade: "websocket" } }, "none")).toEqual({});

  const ticket = await run("/sync/a/ticket", { method: "POST", headers: cookie });
  expect(await (ticket as Response).json()).toHaveProperty("ticket");
  expect(await run("/sync/a/ticket", { method: "POST" })).toHaveProperty("status", 401);
  expect(await run("/sync/a/ticket", { method: "POST" }, "none")).toHaveProperty("status", 404);
  expect(await run("/sync/a/ticket")).toHaveProperty("status", 404);

  const stream = (await run("/sync/a", {
    headers: { accept: "text/event-stream", origin: "https://app.example" },
  })) as Response;
  expect(stream.headers.get("access-control-allow-origin")).toBe("https://app.example");
  expect(await run("/sync/a?conn=x", { method: "POST" })).toHaveProperty("status", 410);
  expect(await run("/sync/a")).toHaveProperty("status", 426);
  expect(await run("/sync/a", { method: "OPTIONS" })).toHaveProperty("status", 204);
  sse.close();
});
