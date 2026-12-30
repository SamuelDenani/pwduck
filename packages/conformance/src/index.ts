import "fake-indexeddb/auto";
import { openStore, type SyncStatus, startSync, type Transport } from "@pwduck/client";
import {
  CLOSE,
  type ClientFrame,
  decodeServerFrame,
  encode,
  PROTOCOL_VERSION,
  type ServerFrame,
} from "@pwduck/protocol";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

export * from "./app.ts";

/** A running adapter, configured with `appOptions` and `auth`. */
export type Target = {
  /** `query` carries the test credential. */
  transport(scope: string, query: string): Transport;
  /** The http address of a scope. */
  url(scope: string): string;
  /** Whether the server has anything stored for the scope. */
  stored(scope: string): Promise<boolean>;
  /** Loses everything the server holds in memory for the scope. */
  restart(scope: string): Promise<void>;
  stop(): Promise<void>;
};

export function conformance(name: string, start: () => Promise<Target>) {
  describe(`conformance: ${name}`, { timeout: 30_000 }, () => {
    let target: Target;
    let scopes = 0;
    let ids = 0;
    const open: Transport[] = [];
    beforeAll(async () => {
      target = await start();
    });
    afterAll(async () => {
      for (const transport of open) transport.close();
      await target.stop();
    });

    /** Clients go first: a runtime may wait for open responses before letting go of a scope. */
    async function restart(scope: string) {
      for (const transport of open.splice(0)) transport.close();
      await target.restart(scope);
      // Lets fetch drop its pooled sockets to the old server instead of reusing one.
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const newScope = () => `scope-${++scopes}`;
    const newId = () => `command-${++ids}`;
    const command = (action: string, args = "", id = newId()): ClientFrame => ({
      type: "command",
      id,
      name: action,
      args,
      clientTime: 0,
    });

    async function connect(scope: string, query = "user=tester") {
      const transport = target.transport(scope, query);
      const frames: ServerFrame[] = [];
      transport.onMessage((data) => frames.push(decodeServerFrame(data)));
      const closed = new Promise<number>((resolve) => transport.onClose(resolve));
      await transport.connect();
      open.push(transport);
      return {
        closed,
        send: (frame: ClientFrame) => transport.send(encode(frame)),
        /** Waits for the next `count` frames. */
        async take(count: number) {
          await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(count), {
            interval: 5,
            timeout: 8000,
          });
          return frames.splice(0, count);
        },
      };
    }

    const hello = (extra: Partial<Extract<ClientFrame, { type: "hello" }>> = {}): ClientFrame => ({
      type: "hello",
      clientId: `client-${++ids}`,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: "v2",
      cursor: 0,
      pending: 0,
      ...extra,
    });

    async function join(scope: string, cursor = 0, appVersion = "v2") {
      const link = await connect(scope);
      link.send(hello({ cursor, appVersion }));
      return link;
    }

    async function ticket(scope: string, user: string, session = user) {
      const response = await fetch(`${target.url(scope)}/ticket?session=${session}`, {
        method: "POST",
        headers: { authorization: user },
      });
      return ((await response.json()) as { ticket: string }).ticket;
    }

    /** Joins and consumes the welcome and snapshot of a new client. */
    async function ready(scope: string) {
      const link = await join(scope);
      await link.take(2);
      return link;
    }

    test("handshake: welcome, snapshot and app update", async () => {
      const link = await join(newScope(), 0, "v1");
      expect(await link.take(3)).toEqual([
        { type: "welcome", mode: "snapshot" },
        { type: "snapshot", seq: 0, entries: [] },
        { type: "appUpdate", appVersion: "v2" },
      ]);
      link.send({ type: "ping" });
      expect(await link.take(1)).toEqual([{ type: "pong" }]);
    });

    test("fan out: the patch reaches the scope before the ack, and no other scope", async () => {
      const scope = newScope();
      const a = await ready(scope);
      const b = await ready(scope);
      const other = await ready(newScope());
      a.send(command("add", "x", "fan"));

      const [patch, ack] = await a.take(2);
      expect(patch).toMatchObject({ type: "patch", seq: 1, changes: [{ key: "item/x" }] });
      expect(ack).toEqual({ type: "ack", id: "fan", status: "applied", seq: 1 });
      expect(await b.take(1)).toEqual([patch]);
      other.send({ type: "ping" });
      expect(await other.take(1)).toEqual([{ type: "pong" }]);
    });

    test("dedup: a repeated command gets the same ack and applies once", async () => {
      const scope = newScope();
      const a = await ready(scope);
      const add = command("add", "once");
      a.send(add);
      const [, ack] = await a.take(2);
      a.send(add);
      expect(await a.take(1)).toEqual([ack]);

      await restart(scope);
      const again = await ready(scope);
      again.send(add);
      expect(await again.take(1)).toEqual([ack]);
    });

    test("rejection: nothing changes and the reason comes back", async () => {
      const scope = newScope();
      const a = await ready(scope);
      for (const [action, reason] of [
        ["reject", "no"],
        ["crash", "internal_error"],
        ["missing", "unknown_command"],
      ] as const) {
        a.send(command(action));
        expect(await a.take(1)).toMatchObject([{ status: "rejected", reason }]);
      }
      const fresh = await join(scope);
      expect(await fresh.take(2)).toMatchObject([{}, { seq: 0, entries: [] }]);
    });

    test("catch up and snapshot, across a restart", async () => {
      const scope = newScope();
      const a = await ready(scope);
      for (const item of ["1", "2", "3", "4", "5"]) a.send(command("add", item));
      await a.take(10);
      await restart(scope);

      const behind = await join(scope, 3);
      expect(await behind.take(3)).toMatchObject([
        { type: "welcome", mode: "resume" },
        { type: "patch", seq: 4 },
        { type: "patch", seq: 5 },
      ]);
      // Only 3 changes are kept, so cursor 1 is too old.
      for (const cursor of [1, 99]) {
        const lost = await join(scope, cursor);
        const [welcome, snapshot] = await lost.take(2);
        expect(welcome).toEqual({ type: "welcome", mode: "snapshot" });
        expect(snapshot).toMatchObject({ type: "snapshot", seq: 5 });
        expect(snapshot?.type === "snapshot" && snapshot.entries).toHaveLength(5);
      }
    });

    /** A scope holding `items`, and the frames of a new client that says `parts` or not. */
    async function load(items: string[], parts?: boolean) {
      const scope = newScope();
      const a = await ready(scope);
      for (const item of items) a.send(command("add", item));
      await a.take(items.length * 2);
      const link = await connect(scope);
      link.send(hello(parts === undefined ? {} : { parts }));
      await link.take(1);
      const snapshots: Extract<ServerFrame, { type: "snapshot" }>[] = [];
      do {
        const [frame] = await link.take(1);
        if (frame?.type !== "snapshot") throw new Error(`expected a snapshot, got ${frame?.type}`);
        snapshots.push(frame);
      } while (snapshots.at(-1)?.more);
      return snapshots;
    }

    test("snapshot: in parts of one state, for the client that takes them", async () => {
      const items = ["1", "2", "3", "4", "5"];
      const parts = await load(items, true);
      expect(parts.length).toBeGreaterThan(1);
      expect(new Set(parts.map((part) => part.seq))).toEqual(new Set([5]));
      expect(parts.flatMap((part) => part.entries.map((entry) => entry.key))).toEqual(
        items.map((item) => `item/${item}`),
      );
      const whole = await load(items);
      expect(whole).toHaveLength(1);
      expect(whole[0]?.entries).toHaveLength(5);
    });

    test("snapshot: a load cut half way leaves nothing behind, and the next completes", async () => {
      const scope = newScope();
      const a = await ready(scope);
      for (const item of ["1", "2", "3", "4", "5"]) a.send(command("add", item));
      await a.take(10);

      const store = await openStore(`${name}-${scope}`);
      const statuses: SyncStatus[] = [];
      const atTheCut: Promise<unknown>[] = [];
      let attempts = 0;
      /** The first connection dies after one part. */
      function flaky(): Transport {
        const inner = target.transport(scope, "user=tester");
        const first = attempts++ === 0;
        let cut = false;
        let closed: (code: number) => void = () => {};
        return {
          connect: () => inner.connect(),
          send: (data) => inner.send(data),
          onMessage(listener) {
            inner.onMessage((data) => {
              if (cut) return;
              listener(data);
              const frame = decodeServerFrame(data);
              if (!first || frame.type !== "snapshot" || !frame.more) return;
              cut = true;
              // After the client has taken the part in.
              setTimeout(() => {
                inner.close();
                closed(1006);
              }, 20);
            });
          },
          onClose(listener) {
            closed = listener;
            inner.onClose(listener);
          },
          close: () => inner.close(),
        };
      }
      const sync = startSync({
        store,
        appVersion: "v2",
        transport: flaky,
        retryMs: 20,
        maxRetryMs: 20,
        onStatus(status) {
          statuses.push(status);
          if (status === "offline") atTheCut.push(Promise.all([store.cursor(), store.list()]));
        },
      });
      try {
        await vi.waitFor(async () => expect(await store.cursor()).toBe(5), {
          interval: 10,
          timeout: 8000,
        });
        expect(await store.list()).toHaveLength(5);
        expect(await Promise.all(atTheCut)).toEqual([[0, []]]);
        // Never `online` with the load half done.
        expect(statuses).toEqual(["connecting", "offline", "connecting", "online"]);
      } finally {
        sync.stop();
        store.close();
      }
    });

    test("auth: no identity, no session", async () => {
      const scope = newScope();
      await ready(scope);
      const link = await connect(scope, "");
      link.send(hello());
      expect(await link.closed).toBe(CLOSE.unauthorized);
      const response = await fetch(`${target.url(scope)}/ticket`, { method: "POST" });
      expect(response.status).toBe(401);
    });

    /** Every way in: the ticket request, a WebSocket, a stream and a posted frame. */
    async function knock(scope: string, query: string, headers: Record<string, string>) {
      const url = target.url(scope);
      const ticketStatus = (await fetch(`${url}/ticket`, { method: "POST", headers })).status;
      const link = target.transport(scope, query);
      const connected = await link.connect().then(
        () => true,
        () => false,
      );
      link.close();
      const stream = await fetch(`${url}?${query}`, { headers: { accept: "text/event-stream" } });
      await stream.body?.cancel();
      const post = await fetch(`${url}?conn=x`, { method: "POST", body: encode(hello()) });
      return [ticketStatus, connected, stream.status, post.status];
    }

    test("auth: no login, nothing is stored", async () => {
      const scope = newScope();
      expect(await knock(scope, "", {})).toEqual([401, false, 401, 410]);
      expect(await target.stored(scope)).toBe(false);
      // The check itself works: after a login there is something.
      await ready(scope);
      expect(await target.stored(scope)).toBe(true);
    });

    test("scopes: an undeclared one is refused even with a login, and nothing is stored", async () => {
      const refused = [404, false, 404, 404];
      expect(await knock("unknown", "user=ana", { authorization: "ana" })).toEqual(refused);
      expect(await target.stored("unknown")).toBe(false);
    });

    test("auth: a ticket works once", async () => {
      const scope = newScope();
      const once = await ticket(scope, "ana");
      const first = await connect(scope, "");
      first.send(hello({ ticket: once }));
      expect(await first.take(1)).toMatchObject([{ type: "welcome" }]);
      const second = await connect(scope, "");
      second.send(hello({ ticket: once }));
      expect(await second.closed).toBe(CLOSE.unauthorized);
    });

    test("auth: other origins need to be listed and get CORS headers", async () => {
      const url = `${target.url(newScope())}/ticket`;
      const from = (origin: string, method = "POST") =>
        fetch(url, { method, headers: { origin, authorization: "ana" } });
      expect((await from("https://evil.example")).status).toBe(403);
      const listed = await from("https://app.example");
      expect(listed.headers.get("access-control-allow-origin")).toBe("https://app.example");
      const preflight = await from("https://app.example", "OPTIONS");
      expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
    });

    test("auth: asks to renew, and closes a session that is not renewed", async () => {
      const scope = newScope();
      const lazy = await connect(scope, "user=ana&ttl=1500");
      const keen = await connect(scope, "user=bo&ttl=1500");
      for (const link of [lazy, keen]) link.send(hello());
      const [, , asked] = await keen.take(3);
      expect(asked).toMatchObject({ type: "reauth" });
      keen.send({ type: "auth", ticket: await ticket(scope, "bo") });
      expect(await lazy.closed).toBe(CLOSE.sessionExpired);
      keen.send({ type: "ping" });
      expect(await keen.take(1)).toEqual([{ type: "pong" }]);
    });

    test("auth: permission is checked when the command is applied", async () => {
      const scope = newScope();
      const admin = await ready(scope);
      const queued = command("add", "parcel", "queued-offline");
      admin.send(command("ban", "tester"));
      await admin.take(2);
      const back = await join(scope);
      await back.take(2);
      back.send(queued);
      expect(await back.take(1)).toMatchObject([{ status: "rejected", reason: "forbidden" }]);
    });

    /** A device with its own login, saying hello under `clientId`. */
    async function device(scope: string, clientId: string, user: string, session: string) {
      const link = await connect(scope, `user=${user}&session=${session}`);
      link.send(hello({ clientId }));
      return link;
    }

    test("revocation: the open connection drops and the login stays out", async () => {
      const scope = newScope();
      const admin = await ready(scope);
      const phone = await device(scope, "phone", "tester", "phone-login");
      await phone.take(2);
      admin.send(command("revoke", "phone"));
      expect(await phone.closed).toBe(CLOSE.revoked);

      // The same id, then a new one: both refused, before and after a restart.
      const same = await device(scope, "phone", "tester", "phone-login");
      expect(await same.closed).toBe(CLOSE.revoked);
      await restart(scope);
      const renamed = await device(scope, "phone-2", "tester", "phone-login");
      expect(await renamed.closed).toBe(CLOSE.revoked);
      const once = await ticket(scope, "tester", "phone-login");
      const ticketed = await connect(scope, "");
      ticketed.send(hello({ clientId: "phone-3", ticket: once }));
      expect(await ticketed.closed).toBe(CLOSE.revoked);

      // Another login of the same person is another device.
      const laptop = await device(scope, "laptop", "tester", "laptop-login");
      expect(await laptop.take(1)).toMatchObject([{ type: "welcome" }]);
    });

    test("revocation: a clientId belongs to whoever used it first", async () => {
      const scope = newScope();
      const owner = await device(scope, "tablet", "ana", "ana-login");
      await owner.take(2);
      const thief = await device(scope, "tablet", "bo", "bo-login");
      expect(await thief.closed).toBe(CLOSE.unauthorized);
      const again = await device(scope, "tablet", "ana", "ana-login-2");
      expect(await again.take(1)).toMatchObject([{ type: "welcome" }]);
    });

    test("protocol: unsupported versions and bad frames close the connection", async () => {
      const newer = await connect(newScope());
      newer.send({
        type: "hello",
        clientId: "c",
        protocolVersion: PROTOCOL_VERSION + 1,
        appVersion: "v2",
        cursor: 0,
        pending: 0,
      });
      expect(await newer.closed).toBe(CLOSE.unsupportedVersion);

      const early = await connect(newScope());
      early.send(command("add", "x"));
      expect(await early.closed).toBe(CLOSE.invalidFrame);
    });
  });
}
