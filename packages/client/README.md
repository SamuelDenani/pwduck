# @pwduck/client

The browser side of PWDuck: a persistent outbox and local store in IndexedDB, a reconnecting sync
loop over WebSocket with SSE as fallback, and one connection shared by all tabs. Not published on
npm yet.

```ts
import { openStore, startSharedSync, WebSocketTransport } from "@pwduck/client";

const store = await openStore("gate");
startSharedSync({
  store,
  appVersion,
  transport: () => new WebSocketTransport(`wss://${location.host}/sync/gate`),
});

store.subscribe(render);
await store.enqueue("add", { unit: "101" });
```

The local database is versioned. When a newer version of the app upgrades it, `store.onOutdated`
runs in the tabs still on the old one, whose store is closed and whose sync has stopped: reload
there. An upgrade keeps the queue, and one that fails leaves the database as it was. The steps are
in `src/schema.ts`.

The app is pessimistic: state changes only when the server says so, and `store.actions()` lists what
is still waiting. A first load, or one too far behind, arrives in parts and reaches the store in one
transaction: until then the store keeps what it had, and the status is not yet `online`. A
connection lost half way starts the load over. For an HTTP API that is not PWDuck, see `@pwduck/http`.
