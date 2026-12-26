import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import { openStore, uuidv7 } from "./index.ts";

let databases = 0;
const fresh = () => openStore(`store-${databases++}`);

test("uuidv7 carries the time and the version", () => {
  const id = uuidv7(0x0190_0000_0000);
  expect(id).toMatch(/^01900000-0000-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(uuidv7()).not.toBe(uuidv7());
});

test("the queue and the client id survive closing and reopening, in order", async () => {
  const first = await openStore("reopen");
  await first.enqueue("a", 1);
  await first.enqueue("b", null, 7);
  first.close();

  const again = await openStore("reopen");
  expect(again.clientId).toBe(first.clientId);
  const actions = await again.actions();
  expect(actions.map((a) => [a.name, a.status, a.expectedVersion])).toEqual([
    ["a", "pending", undefined],
    ["b", "pending", 7],
  ]);
});

test("an ack never changes state, and the action leaves once the patch arrives", async () => {
  const store = await fresh();
  const action = await store.enqueue("add", "x");
  await store.markSent(action.id);
  await store.settle({ type: "ack", id: action.id, status: "applied", seq: 1 });

  expect(await store.list()).toEqual([]);
  expect(await store.actions()).toMatchObject([{ status: "applied", attempts: 1, seq: 1 }]);
  expect(await store.unacked()).toEqual([]);

  await store.apply({ type: "patch", seq: 1, changes: [{ op: "put", key: "i/1", value: "x" }] });
  expect(await store.get("i/1")).toBe("x");
  expect(await store.actions()).toEqual([]);
});

test("an ack after its patch removes the action at once", async () => {
  const store = await fresh();
  const action = await store.enqueue("add", "x");
  await store.apply({ type: "patch", seq: 1, changes: [] });
  await store.settle({ type: "ack", id: action.id, status: "applied", seq: 1 });
  expect(await store.actions()).toEqual([]);
});

test("a rejected action keeps its reason, is not sent again and can be dismissed", async () => {
  const store = await fresh();
  const action = await store.enqueue("add", "x");
  await store.dismiss(action.id);
  expect(await store.actions()).toHaveLength(1);

  await store.settle({ type: "ack", id: action.id, status: "rejected", reason: "sem acesso" });
  expect(await store.unacked()).toEqual([]);
  expect(await store.actions()).toMatchObject([{ status: "rejected", lastError: "sem acesso" }]);

  await store.dismiss(action.id);
  expect(await store.actions()).toEqual([]);
});

test("patches apply once, delete keys, and a snapshot replaces everything", async () => {
  const store = await fresh();
  await store.apply({
    type: "patch",
    seq: 2,
    changes: [
      { op: "put", key: "a/1", value: 1 },
      { op: "put", key: "a/2", value: 2 },
      { op: "put", key: "b/1", value: 3 },
    ],
  });
  await store.apply({ type: "patch", seq: 2, changes: [{ op: "del", key: "a/1" }] });
  expect(await store.list("a/")).toHaveLength(2);

  await store.apply({ type: "patch", seq: 3, changes: [{ op: "del", key: "a/1" }] });
  expect(await store.list("a/")).toEqual([{ key: "a/2", value: 2 }]);

  await store.apply({ type: "snapshot", seq: 1, entries: [{ key: "c", value: true }] });
  expect(await store.list()).toEqual([{ key: "c", value: true }]);
  expect(await store.cursor()).toBe(1);
});

test("unknown ids are ignored, subscribers hear writes and failures abort", async () => {
  const store = await fresh();
  const listener = vi.fn();
  const stop = store.subscribe(listener);
  await store.markSent("nope");
  await store.settle({ type: "ack", id: "nope", status: "applied", seq: 1 });
  await store.dismiss("nope");
  expect(listener).toHaveBeenCalledTimes(3);
  stop();
  await store.enqueue("a", 1);
  expect(listener).toHaveBeenCalledTimes(3);

  // A function cannot be stored, so the whole patch is rolled back.
  const bad = { op: "put" as const, key: "bad", value: (() => {}) as never };
  await expect(
    store.apply({ type: "patch", seq: 9, changes: [{ op: "put", key: "ok", value: 1 }, bad] }),
  ).rejects.toThrow();
  expect(await store.list()).toEqual([]);
  expect(await store.cursor()).toBe(0);
});
