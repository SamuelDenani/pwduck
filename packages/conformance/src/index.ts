import type { Transport } from "@pwduck/client";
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

/** A running adapter, configured with `appOptions`. */
export type Target = {
  transport(scope: string): Transport;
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

    async function connect(scope: string) {
      const transport = target.transport(scope);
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

    async function join(scope: string, cursor = 0, appVersion = "v2") {
      const link = await connect(scope);
      link.send({
        type: "hello",
        clientId: `client-${++ids}`,
        protocolVersion: PROTOCOL_VERSION,
        appVersion,
        cursor,
        pending: 0,
      });
      return link;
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
