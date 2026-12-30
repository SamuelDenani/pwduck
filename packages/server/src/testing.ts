import { expect, test } from "vitest";
import type { Storage } from "./storage.ts";

/** What every Storage implementation has to do. */
export function storageContract(create: () => Storage) {
  test("lists entries by prefix in key order and returns copies", () => {
    const storage = create();
    storage.write({ op: "put", key: "a/2", value: 2 });
    storage.write({ op: "put", key: "a/1", value: { n: 1 } });
    storage.write({ op: "put", key: "a_", value: null });
    expect(storage.list("a/")).toEqual([
      { key: "a/1", value: { n: 1 } },
      { key: "a/2", value: 2 },
    ]);
    expect(storage.list("")).toHaveLength(3);
    (storage.get("a/1") as { n: number }).n = 9;
    expect(storage.get("a/1")).toEqual({ n: 1 });
    storage.write({ op: "del", key: "a/1" });
    expect(storage.get("a/1")).toBeUndefined();
  });

  test("keeps the log in order and trims it", () => {
    const storage = create();
    expect(storage.seq()).toBe(0);
    for (const seq of [1, 2, 3]) storage.append({ seq, changes: [{ op: "del", key: "k" }] });
    expect(storage.since(1).map((e) => e.seq)).toEqual([2, 3]);
    storage.trim(2);
    expect(storage.since(0)).toEqual([{ seq: 3, changes: [{ op: "del", key: "k" }] }]);
    expect(storage.seq()).toBe(3);
  });

  test("remembers acks until told to forget", () => {
    const storage = create();
    const ack = { type: "ack", id: "1", status: "applied", seq: 1 } as const;
    storage.remember(ack, "c", 100);
    expect(storage.processed("1")).toEqual(ack);
    storage.forget(100);
    expect(storage.processed("1")).toEqual(ack);
    storage.forget(101);
    expect(storage.processed("1")).toBeUndefined();
  });

  test("keeps private values until they expire or are deleted", () => {
    const storage = create();
    storage.setPrivate("a", { n: 1 }, 100);
    storage.setPrivate("b", true);
    expect([storage.getPrivate("a", 99), storage.getPrivate("a", 100)]).toEqual([
      { n: 1 },
      undefined,
    ]);
    storage.purgePrivate(100);
    expect(storage.getPrivate("a", 0)).toBeUndefined();
    expect(storage.getPrivate("b", 100)).toBe(true);
    storage.deletePrivate("b");
    expect(storage.getPrivate("b", 0)).toBeUndefined();
    expect(storage.list("")).toEqual([]);
  });

  test("rolls a failed transaction back completely", () => {
    const storage = create();
    expect(storage.transaction(() => 1)).toBe(1);
    expect(() =>
      storage.transaction(() => {
        storage.write({ op: "put", key: "k", value: 1 });
        storage.append({ seq: 1, changes: [] });
        storage.remember({ type: "ack", id: "1", status: "applied", seq: 1 }, "c", 1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect([storage.get("k"), storage.seq(), storage.processed("1")]).toEqual([
      undefined,
      0,
      undefined,
    ]);
  });
}
