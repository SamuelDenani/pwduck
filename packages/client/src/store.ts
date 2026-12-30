import type { Entry, Json, ServerFrame } from "@pwduck/protocol";
import { openDatabase } from "./schema.ts";
import { uuidv7 } from "./uuid.ts";

export type ActionStatus = "pending" | "sent" | "applied" | "rejected";

export type Action = {
  /** Assigned by IndexedDB, so the queue is FIFO even across tabs. */
  order: number;
  id: string;
  name: string;
  args: Json;
  createdAt: number;
  expectedVersion?: number;
  status: ActionStatus;
  attempts: number;
  lastError?: string;
  /** Where the effect landed. The action stays listed until the cursor gets there. */
  seq?: number;
};

export type Ack = Extract<ServerFrame, { type: "ack" }>;
export type StateFrame = Extract<ServerFrame, { type: "patch" | "snapshot" }>;

const STORES = ["outbox", "entries", "meta"];

const request = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export async function openStore(name: string, factory: IDBFactory = indexedDB) {
  const db = await openDatabase(name, factory);
  // Best effort: asks the browser not to evict the queue.
  globalThis.navigator?.storage?.persist?.().catch(() => {});

  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  // Tabs share the database, so each one hears about the others' writes.
  const channel = new BroadcastChannel(`pwduck-store:${name}`);
  channel.onmessage = notify;
  const outdated = new Set<() => void>();
  // Newer code in another tab is upgrading the database. Holding on would block it.
  db.onversionchange = () => {
    channel.close();
    db.close();
    for (const listener of outdated) listener();
  };

  async function run<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>) {
    const tx = db.transaction(STORES, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    });
    done.catch(() => {});
    let result: T;
    try {
      result = await work(tx);
    } catch (error) {
      try {
        tx.abort();
      } catch {
        // A failed request may have aborted it already; keep the original error.
      }
      throw error;
    }
    await done;
    if (mode === "readwrite") {
      channel.postMessage(null);
      notify();
    }
    return result;
  }

  const outbox = (tx: IDBTransaction) => tx.objectStore("outbox");
  const meta = (tx: IDBTransaction) => tx.objectStore("meta");
  const readCursor = async (tx: IDBTransaction) =>
    ((await request(meta(tx).get("cursor"))) as number | undefined) ?? 0;
  const byId = (tx: IDBTransaction, id: string) =>
    request(outbox(tx).index("id").get(id)) as Promise<Action | undefined>;
  const all = (tx: IDBTransaction) => request(outbox(tx).getAll()) as Promise<Action[]>;

  const clientId = await run("readwrite", async (tx) => {
    const known = (await request(meta(tx).get("clientId"))) as string | undefined;
    if (known) return known;
    const created = uuidv7();
    meta(tx).put(created, "clientId");
    return created;
  });

  return {
    name,
    clientId,

    enqueue: (actionName: string, args: Json, expectedVersion?: number) =>
      run("readwrite", async (tx) => {
        const action: Omit<Action, "order"> = {
          id: uuidv7(),
          name: actionName,
          args,
          createdAt: Date.now(),
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
          status: "pending",
          attempts: 0,
        };
        const order = (await request(outbox(tx).add(action))) as number;
        return { ...action, order } as Action;
      }),

    /** Every action still shown to the user, oldest first. */
    actions: () => run("readonly", all),

    /** What has to be (re)sent, oldest first. */
    unacked: () =>
      run("readonly", async (tx) =>
        (await all(tx)).filter((a) => a.status === "pending" || a.status === "sent"),
      ),

    markSent: (id: string) =>
      run("readwrite", async (tx) => {
        const action = await byId(tx, id);
        if (action) outbox(tx).put({ ...action, status: "sent", attempts: action.attempts + 1 });
      }),

    /** An ack only settles the action. State changes come through `apply`. */
    settle: (ack: Ack) =>
      run("readwrite", async (tx) => {
        const action = await byId(tx, ack.id);
        if (!action) return;
        if (ack.status === "rejected") {
          outbox(tx).put({ ...action, status: "rejected", lastError: ack.reason });
        } else if (ack.seq <= (await readCursor(tx))) {
          outbox(tx).delete(action.order);
        } else {
          outbox(tx).put({ ...action, status: "applied", seq: ack.seq });
        }
      }),

    dismiss: (id: string) =>
      run("readwrite", async (tx) => {
        const action = await byId(tx, id);
        if (action?.status === "rejected") outbox(tx).delete(action.order);
      }),

    apply: (frame: StateFrame) =>
      run("readwrite", async (tx) => {
        const entries = tx.objectStore("entries");
        if (frame.type === "snapshot") {
          entries.clear();
          for (const entry of frame.entries) entries.put(entry);
        } else {
          if (frame.seq <= (await readCursor(tx))) return;
          for (const change of frame.changes) {
            if (change.op === "put") entries.put({ key: change.key, value: change.value });
            else entries.delete(change.key);
          }
        }
        meta(tx).put(frame.seq, "cursor");
        for (const action of await all(tx)) {
          if (action.seq !== undefined && action.seq <= frame.seq) outbox(tx).delete(action.order);
        }
      }),

    cursor: () => run("readonly", readCursor),

    get: (key: string) =>
      run("readonly", async (tx) => {
        const entry = await request(tx.objectStore("entries").get(key));
        return (entry as Entry | undefined)?.value;
      }),

    /** Entries whose key starts with `prefix`, in key order. */
    list: (prefix = "") =>
      run("readonly", async (tx) => {
        const range = prefix ? IDBKeyRange.bound(prefix, `${prefix}\uffff`) : undefined;
        return (await request(tx.objectStore("entries").getAll(range))) as Entry[];
      }),

    /**
     * Called when a newer version of the app takes the database over. This store is closed by then:
     * reload to run the new version.
     */
    onOutdated(listener: () => void) {
      outdated.add(listener);
      return () => {
        outdated.delete(listener);
      };
    },

    /** Called after every committed change, made here or in another tab. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    close() {
      channel.close();
      db.close();
    },
  };
}

export type ClientStore = Awaited<ReturnType<typeof openStore>>;
