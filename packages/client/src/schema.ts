/** One step of the local database's schema, run inside the upgrade transaction. */
export type Migration = (db: IDBDatabase, tx: IDBTransaction) => void;

/**
 * The schema, one step per version, oldest first. Append only: a step that shipped has already run
 * on someone's device.
 *
 * `outbox` holds what the user did and the server has not confirmed, so a step changes its records
 * in place and never recreates the store. `entries` is a copy of the server's state: a step may
 * clear it, together with `cursor` in `meta`, and the server sends it again.
 *
 * A step only makes IndexedDB requests. Awaiting anything else would let the transaction commit.
 */
export const migrations: Migration[] = [
  (db) => {
    db.createObjectStore("outbox", { keyPath: "order", autoIncrement: true }).createIndex(
      "id",
      "id",
      { unique: true },
    );
    db.createObjectStore("entries", { keyPath: "key" });
    db.createObjectStore("meta");
  },
];

/**
 * Opens the database at the version these steps make, running the ones it has not had. They commit
 * together: if one fails the database stays as it was. Rejects with `VersionError` when newer code
 * already upgraded it.
 */
export function openDatabase(name: string, factory: IDBFactory, steps = migrations) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const opening = factory.open(name, steps.length);
    let failure: unknown;
    opening.onupgradeneeded = ({ oldVersion }) => {
      const tx = opening.transaction as IDBTransaction;
      try {
        for (const step of steps.slice(oldVersion)) step(opening.result, tx);
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(failure ?? opening.error);
  });
}
