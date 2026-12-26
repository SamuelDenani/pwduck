import "fake-indexeddb/auto";
import { type ClientFrame, decodeClientFrame, encode, type ServerFrame } from "@pwduck/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { openStore, type SyncStatus, startSharedSync, type Transport } from "./index.ts";

function fakeTransport() {
  const link = {
    sent: [] as ClientFrame[],
    message: (_: string) => {},
    connect: async () => {},
    send: (data: string) => void link.sent.push(decodeClientFrame(data)),
    close: () => {},
    onMessage(listener: (data: string) => void) {
      link.message = listener;
    },
    onClose() {},
    receive: (frame: ServerFrame) => link.message(encode(frame)),
  } satisfies Transport & Record<string, unknown>;
  return link;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function tab(name: string) {
  const store = await openStore(name);
  const links: ReturnType<typeof fakeTransport>[] = [];
  const statuses: SyncStatus[] = [];
  const onAppUpdate = vi.fn();
  const sync = startSharedSync({
    store,
    appVersion: "v1",
    onStatus: (status) => statuses.push(status),
    onAppUpdate,
    transport: () => {
      const link = fakeTransport();
      links.push(link);
      return link;
    },
  });
  cleanups.push(() => {
    sync.stop();
    store.close();
  });
  return { store, sync, links, statuses, onAppUpdate };
}

const until = (check: () => void | Promise<void>) => vi.waitFor(check, { interval: 2 });
const link = (of: { links: ReturnType<typeof fakeTransport>[] }) =>
  of.links.at(-1) as ReturnType<typeof fakeTransport>;
const sentTypes = (of: { links: ReturnType<typeof fakeTransport>[] }) =>
  link(of).sent.map((f) => f.type);

test("one tab connects, serves the others and hands over when it goes", async () => {
  const owner = await tab("shared");
  await until(() => expect(owner.links).toHaveLength(1));
  const follower = await tab("shared");
  await until(() => expect(sentTypes(owner)).toContain("hello"));
  link(owner).receive({ type: "welcome", mode: "resume" });
  await until(() => expect(follower.statuses.at(-1)).toBe("online"));

  const heard = vi.fn();
  follower.store.subscribe(heard);
  const action = await follower.store.enqueue("add", "x");
  await until(() => expect(sentTypes(owner)).toContain("command"));
  link(owner).receive({ type: "patch", seq: 1, changes: [{ op: "put", key: "k", value: "x" }] });
  link(owner).receive({ type: "ack", id: action.id, status: "applied", seq: 1 });
  link(owner).receive({ type: "appUpdate", appVersion: "v2" });
  await until(() => expect(follower.onAppUpdate).toHaveBeenCalledWith("v2"));
  await until(async () => expect(await follower.store.actions()).toEqual([]));
  expect(await follower.store.get("k")).toBe("x");
  expect(heard).toHaveBeenCalled();
  expect(follower.links).toEqual([]);

  await follower.store.enqueue("add", "y");
  follower.sync.wake();
  owner.sync.stop();
  await until(() => expect(follower.links).toHaveLength(1));
  await until(() => expect(sentTypes(follower)).toContain("hello"));
  link(follower).receive({ type: "welcome", mode: "resume" });
  await until(() => expect(sentTypes(follower)).toContain("command"));
});

test("a tab stopped while waiting never connects", async () => {
  const owner = await tab("waiting");
  await until(() => expect(owner.links).toHaveLength(1));
  const waiting = await tab("waiting");
  waiting.sync.stop();
  owner.sync.stop();
  const next = await tab("waiting");
  await until(() => expect(next.links).toHaveLength(1));
  expect(waiting.links).toEqual([]);
});
