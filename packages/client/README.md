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

The app is pessimistic: state changes only when the server says so, and `store.actions()` lists what
is still waiting. For an HTTP API that is not PWDuck, see `@pwduck/http`.
