# @pwduck/cloudflare

PWDuck on Cloudflare Workers: one Durable Object per scope, with SQLite and WebSocket hibernation.
Not published on npm yet, and tested only on the local runtime.

```ts
import { pwduckScope, routeSync } from "@pwduck/cloudflare";

export const Scope = pwduckScope({ auth: "none", scopes: ["gate"], mutators, appVersion });

export default {
  fetch: (request, env) =>
    routeSync(request, env.SCOPE, ["gate"]) ?? new Response(null, { status: 404 }),
};
```

The Durable Object binding must use SQLite storage.
