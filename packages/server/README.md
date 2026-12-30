# @pwduck/server

The platform independent core of a PWDuck server: command deduplication, mutators, change log,
snapshot, authentication and the SSE fallback. Apps run it through an adapter, `@pwduck/node` or
`@pwduck/cloudflare`, and write mutators against this package. Not published on npm yet.

```ts
import { type Mutator, Rejection } from "@pwduck/server";

export const mutators: Record<string, Mutator> = {
  add(context, args) {
    const { id, unit } = args as { id: string; unit: string };
    if (!unit) throw new Rejection("missing unit");
    context.put(`parcel/${id}`, { unit });
  },
};
```

`@pwduck/server/testing` has `storageContract`, the tests every `Storage` implementation has to
pass. It needs `vitest`.
