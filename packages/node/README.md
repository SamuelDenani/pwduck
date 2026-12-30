# @pwduck/node

PWDuck on a Node process with SQLite, one file per scope. Needs Node 24. Not published on npm yet.

```ts
import { createNodeServer } from "@pwduck/node";

const server = createNodeServer({
  auth: "none",
  scopes: ["gate"],
  mutators,
  dataDir: "data",
  staticDir: "dist",
  appVersion,
});
await server.listen(4848);
```

It listens on loopback unless told otherwise. Put HTTPS in front of it: a service worker needs it.

`openDatabase(path)` is the same SQLite wrapper, for the app's own tables and for
`sqlIdempotency` from `@pwduck/http/server`.
