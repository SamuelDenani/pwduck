import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import { openStore, type SyncStatus, startSharedSync, type Transport } from "./index.ts";
import { type Migration, migrations, openDatabase } from "./schema.ts";

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const queued = [
  { id: "a", name: "add", args: 1, createdAt: 1, status: "pending", attempts: 0 },
  { id: "b", name: "add", args: 2, createdAt: 2, status: "sent", attempts: 3, expectedVersion: 7 },
  { id: "c", name: "add", args: 3, createdAt: 3, status: "rejected", attempts: 1, lastError: "no" },
  { id: "d", name: "add", args: 4, createdAt: 4, status: "applied", attempts: 1, seq: 9 },
];

/**
 * A database as version 1 left it on a device, written out by hand. It must not follow the code: it
 * is what later versions have to carry over.
 */
async function version1(name: string) {
  const opening = indexedDB.open(name, 1);
  opening.onupgradeneeded = () => {
    const db = opening.result;
    db.createObjectStore("outbox", { keyPath: "order", autoIncrement: true }).createIndex(
      "id",
      "id",
      { unique: true },
    );
    db.createObjectStore("entries", { keyPath: "key" });
    db.createObjectStore("meta");
  };
  const db = await done(opening);
  const tx = db.transaction(["outbox", "entries", "meta"], "readwrite");
  for (const action of queued) tx.objectStore("outbox").add({ ...action });
  tx.objectStore("entries").put({ key: "k", value: true });
  tx.objectStore("meta").put("device-1", "clientId");
  tx.objectStore("meta").put(5, "cursor");
  await new Promise((resolve) => {
    tx.oncomplete = resolve;
  });
  db.close();
}

const outbox = (db: IDBDatabase) => done(db.transaction("outbox").objectStore("outbox").getAll());

/** A made up next version: every queued action gets a field and the store an index. */
const next: Migration = (_, tx) => {
  const store = tx.objectStore("outbox");
  store.createIndex("status", "status");
  const walk = store.openCursor();
  walk.onsuccess = () => {
    const cursor = walk.result;
    if (!cursor) return;
    cursor.update({ ...cursor.value, priority: 0 });
    cursor.continue();
  };
};

test("today's code opens a version 1 database with everything in it", async () => {
  await version1("current");
  const store = await openStore("current");
  expect(store.clientId).toBe("device-1");
  expect(await store.cursor()).toBe(5);
  expect(await store.get("k")).toBe(true);
  expect(await store.actions()).toMatchObject(queued);
  expect((await store.unacked()).map((action) => action.id)).toEqual(["a", "b"]);
  store.close();
});

test("an upgrade keeps the queue, in order, and the order goes on from there", async () => {
  await version1("upgraded");
  const db = await openDatabase("upgraded", indexedDB, [...migrations, next]);
  expect(db.version).toBe(migrations.length + 1);
  expect(await outbox(db)).toEqual(
    queued.map((action, i) => ({ ...action, order: i + 1, priority: 0 })),
  );
  const tx = db.transaction(["outbox", "meta"], "readwrite");
  expect(await done(tx.objectStore("outbox").add({ id: "e" }))).toBe(5);
  expect(await done(tx.objectStore("meta").get("clientId"))).toBe("device-1");
  db.close();
});

test("an upgrade that fails leaves the old database as it was", async () => {
  await version1("failed");
  const broken: Migration = (db, tx) => {
    next(db, tx);
    tx.objectStore("outbox").clear();
    throw new Error("bad step");
  };
  await expect(openDatabase("failed", indexedDB, [...migrations, broken])).rejects.toThrow(
    "bad step",
  );
  const store = await openStore("failed");
  expect(await store.actions()).toMatchObject(queued);
  expect((await store.actions())[0]).not.toHaveProperty("priority");
  store.close();
});

test("a tab on the old version lets go of the database and of the connection", async () => {
  const store = await openStore("outdated");
  await store.enqueue("add", "kept");
  const statuses: SyncStatus[] = [];
  const transport: Transport = {
    connect: async () => {},
    send: () => {},
    close: () => {},
    onMessage: () => {},
    onClose: () => {},
  };
  const sync = startSharedSync({
    store,
    appVersion: "v1",
    transport: () => transport,
    onStatus: (status) => statuses.push(status),
  });
  await vi.waitFor(() => expect(statuses).toEqual(["connecting"]));
  const outdated = vi.fn();
  store.onOutdated(outdated);

  // Not blocked by the tab that was open.
  const db = await openDatabase("outdated", indexedDB, [...migrations, next]);
  expect(outdated).toHaveBeenCalled();
  expect(statuses.at(-1)).toBe("stopped");
  await vi.waitFor(async () => {
    const { held } = await navigator.locks.query();
    expect(held?.map((lock) => lock.name)).not.toContain("pwduck-sync:outdated");
  });
  expect(await outbox(db)).toMatchObject([{ args: "kept" }]);
  db.close();
  sync.stop();

  // The old code cannot open what the new one left.
  await expect(openStore("outdated")).rejects.toMatchObject({ name: "VersionError" });
});
