/** One saved read. `key` is the query key, never the URL. */
export type Saved = {
  key: string;
  data: unknown;
  savedAt: number;
  expiresAt: number;
  usedAt: number;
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

  return {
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

    /** Removes every expired read, including those no query asks for anymore. */
    purge: () =>
      run("reads", "readwrite", (reads) =>
        drop(reads.index("expiresAt"), IDBKeyRange.upperBound(Date.now()), () => true),
      ),

    clearReads: () =>
      run("reads", "readwrite", async (reads) => {
        reads.clear();
      }),

    close: () => db.close(),
  };
}

export type Db = Awaited<ReturnType<typeof openDb>>;
