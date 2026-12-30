import type { HttpError } from "./errors.ts";

/** One saved read. `key` is the query key, never the URL. */
export type Saved = {
  key: string;
  data: unknown;
  savedAt: number;
  expiresAt: number;
  usedAt: number;
};

/** One queued write. Of what the app gave, only the name and the arguments. */
export type Queued = {
  /** Assigned by IndexedDB, so the queue is FIFO even across tabs. */
  order: number;
  /** Sent as `Idempotency-Key` on every attempt. */
  id: string;
  name: string;
  args: unknown;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "rejected";
  attempts: number;
  /** Consecutive failures, for the backoff. */
  failures: number;
  /** 500 answers so far. */
  serverErrors: number;
  /** Backoff: not before this, unless something wakes the queue. */
  notBefore: number;
  /** `Retry-After`: not before this, whatever happens. */
  retryAt: number;
  origin?: string;
  error?: HttpError;
  /** How many times `resume` saw this write, to tell a 401 sent before it from one after. */
  resumed?: number;
  /** What the server said when it rejected the write. */
  reason?: string;
};

export const MAX_READS = 200;
export const MAX_READ_BYTES = 1024 * 1024;

const request = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export async function openDb(name: string, factory: IDBFactory) {
  const opening = factory.open(name, 1);
  opening.onupgradeneeded = () => {
    const reads = opening.result.createObjectStore("reads", { keyPath: "key" });
    reads.createIndex("usedAt", "usedAt");
    reads.createIndex("expiresAt", "expiresAt");
    opening.result
      .createObjectStore("writes", { keyPath: "order", autoIncrement: true })
      .createIndex("id", "id", { unique: true });
  };
  const db = await request(opening);
  db.onversionchange = () => db.close();

  async function run<T>(
    store: string,
    mode: IDBTransactionMode,
    work: (objects: IDBObjectStore) => Promise<T>,
  ) {
    const tx = db.transaction(store, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    });
    done.catch(() => {});
    const result = await work(tx.objectStore(store));
    await done;
    return result;
  }

  // Strictly increasing, so reads used within the same millisecond still have an order.
  let lastUse = 0;
  const use = () => {
    lastUse = Math.max(Date.now(), lastUse + 1);
    return lastUse;
  };

  /** Deletes records in index order while `more` says so. */
  const drop = (index: IDBIndex, range: IDBKeyRange | null, more: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const cursor = index.openCursor(range);
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        if (!cursor.result || !more()) return resolve();
        cursor.result.delete();
        cursor.result.continue();
      };
    });

  const allWrites = (writes: IDBObjectStore) => request(writes.getAll()) as Promise<Queued[]>;

  /** Applies `change` to every write it returns a new version of. Resolves to how many. */
  const rewrite = (change: (write: Queued) => Queued | undefined) =>
    run("writes", "readwrite", async (writes) => {
      let changed = 0;
      for (const write of await allWrites(writes)) {
        const next = change(write);
        if (!next) continue;
        writes.put(next);
        changed++;
      }
      return changed;
    });

  return {
    add: (write: Omit<Queued, "order">) =>
      run("writes", "readwrite", async (writes) => {
        await request(writes.add(write));
      }),

    /** Oldest first. */
    writes: () => run("writes", "readonly", allWrites),

    /** False when the write is gone, dismissed or cleared meanwhile. */
    update: (id: string, change: (write: Queued) => Queued) =>
      run("writes", "readwrite", async (writes) => {
        const write = (await request(writes.index("id").get(id))) as Queued | undefined;
        if (write) writes.put(change(write));
        return write !== undefined;
      }),

    remove: (id: string) =>
      run("writes", "readwrite", async (writes) => {
        const order = await request(writes.index("id").getKey(id));
        if (order !== undefined) writes.delete(order);
      }),

    /** Ends the backoff of what goes to `origin`, or of everything. */
    wake: (origin?: string) =>
      rewrite((write) =>
        write.status === "pending" &&
        write.notBefore > Date.now() &&
        (origin === undefined || write.origin === origin)
          ? { ...write, notBefore: 0 }
          : undefined,
      ),

    /** Lets the writes that stopped at a 401 be sent again. */
    resume: () =>
      rewrite((write) => {
        if (write.status !== "pending") return;
        const { error, ...rest } = write;
        const next = { ...rest, resumed: (write.resumed ?? 0) + 1 };
        return error && error.kind !== "unauthorized" ? { ...next, error } : next;
      }),

    clearWrites: () =>
      run("writes", "readwrite", async (writes) => {
        const dropped = await allWrites(writes);
        writes.clear();
        return dropped;
      }),

    /** The saved read, unless it is older than `maxAgeMs`, which deletes it. */
    read: (key: string, maxAgeMs: number) =>
      run("reads", "readwrite", async (reads) => {
        const saved = (await request(reads.get(key))) as Saved | undefined;
        if (!saved) return;
        if (Date.now() >= saved.savedAt + maxAgeMs) {
          reads.delete(key);
          return;
        }
        reads.put({ ...saved, usedAt: use() });
        return saved;
      }),

    save: (saved: Omit<Saved, "usedAt">) =>
      run("reads", "readwrite", async (reads) => {
        await request(reads.put({ ...saved, usedAt: use() }));
        let excess = (await request(reads.count())) - MAX_READS;
        if (excess > 0) await drop(reads.index("usedAt"), null, () => excess-- > 0);
      }),

    forget: (key: string) =>
      run("reads", "readwrite", async (reads) => {
        reads.delete(key);
      }),

    /**
     * Removes every expired read, including those no query asks for anymore. Resolves to when the
     * next one expires.
     */
    purge: () =>
      run("reads", "readwrite", async (reads) => {
        const index = reads.index("expiresAt");
        await drop(index, IDBKeyRange.upperBound(Date.now()), () => true);
        const [next] = (await request(index.getAll(null, 1))) as Saved[];
        return next?.expiresAt;
      }),

    clearReads: () =>
      run("reads", "readwrite", async (reads) => {
        reads.clear();
      }),

    close: () => db.close(),
  };
}

export type Db = Awaited<ReturnType<typeof openDb>>;

/** Who last logged in under a name, in any tab of this browser. */
export async function openUsers(name: string, factory: IDBFactory) {
  const opening = factory.open(`pwduck-http-user:${JSON.stringify(name)}`, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("current");
  const db = await request(opening);
  db.onversionchange = () => db.close();
  const current = (mode: IDBTransactionMode) =>
    db.transaction("current", mode).objectStore("current");

  return {
    set: async (user: string) => {
      await request(current("readwrite").put(user, "user"));
    },
    get: () => request(current("readonly").get("user")) as Promise<string | undefined>,
    close: () => db.close(),
  };
}
