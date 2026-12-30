# PWDuck

An offline-first PWA framework: a permanent WebSocket connection (with SSE as fallback), a local action queue and a pessimistic app.

One core and two adapters, Cloudflare and Node (for a homelab), in the spirit of Next.js.

## Packages

| Package               | What it is                                                           |
| --------------------- | -------------------------------------------------------------------- |
| `@pwduck/protocol`    | Frames, validation, version and close codes                          |
| `@pwduck/client`      | Outbox and local store (IndexedDB), sync loop, transports, multi tab |
| `@pwduck/http`        | Saved reads and queued writes for any HTTP API, `/server` for backs  |
| `@pwduck/sw`          | Service worker with hashed precache and updates                      |
| `@pwduck/server`      | Platform independent core: dedup, mutators, change log, auth, SSE    |
| `@pwduck/node`        | Node process with SQLite                                             |
| `@pwduck/cloudflare`  | Durable Object adapter                                               |
| `@pwduck/conformance` | The suite both adapters pass                                         |
| `@pwduck/example`     | Small app with no UI framework                                       |

## Any other HTTP API

`@pwduck/http` does the same for an API that is not PWDuck: what was read stays on screen while the
back end is unreachable, and what was written waits on disk. It needs none of the other packages.

```ts
import { createHttp } from "@pwduck/http";

const http = await createHttp({ name: "gate", user: null });

const notes = http.query({
  key: ["notes"],
  request: () => new Request("/api/notes"),
  parse: async (response) => Notes.parse(await response.json()),
  maxAgeMs: 24 * 60 * 60 * 1000,
});
notes.subscribe(({ data, source }) => {}); // source: "network" or "saved"

const add = http.mutation({
  name: "note",
  request: (text: string) =>
    new Request("/api/notes", { method: "POST", body: JSON.stringify({ text }) }),
  idempotent: true,
  invalidates: [["notes"]],
});
await add.enqueue("gate is stuck"); // resolves once on disk
```

The server applies each write once with `idempotent` from `@pwduck/http/server`. The
[package README](packages/http/README.md) has the rest, and the example does this in
`src/board.ts` and `src/notes.ts`.

## Development

Node 24 and pnpm.

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm exec playwright install chromium
pnpm e2e
pnpm build && pnpm check:packages
```

## Packaging

Nothing is published yet, and every package is `private`.

In this repository the packages export their TypeScript sources. `pnpm build` writes `.js` and
`.d.ts` to each `dist`, and `pnpm pack` points `exports` there (`publishConfig`). Node does not
strip types inside `node_modules`, so `pnpm check:packages` installs the `.tgz` files in an empty
project, then imports, runs and typechecks them.

[Changesets](https://github.com/changesets/changesets) keeps one version number for all packages:
add a note with `pnpm changeset` in a change that users will notice.

`protocol`, `client`, `server`, `sw`, `node`, `cloudflare` and `http` are meant to be public;
`conformance` and `example` are internal. A subpath is the same piece seen from another side:
`@pwduck/sw/build`, `@pwduck/http/server`, `@pwduck/server/testing`.

## Server configuration

Both adapters take the same three things:

- `scopes`: the only scopes that exist. Any other name gets a 404 before anything is created, so
  declare the same list for `routeSync` on Cloudflare.
- `auth`: `"none"`, or an `authenticate` function. It runs before a scope is created.
- `mutators`: what the app can do.

`authenticate` returns `{ user, session }`: `user` is a stable id of the person, `session` of this
login, the same across renewals. A mutator that calls `context.revoke(clientId)` revokes the logins
that used that device, so it cannot come back under another `clientId`. Removing the person's
access (their password, their permission) is still up to the app. A `clientId` belongs to the first
person who used it: on a shared computer, open one store per user.

## Run the example on your phone

A Mac in your tailnet can serve it over HTTPS. Start the app, which listens on loopback only:

```sh
pnpm install
pnpm --filter @pwduck/example start
```

Check with `tailscale serve status` that port 4848 is free, then publish it to the tailnet:

```sh
tailscale serve --bg --https=4848 http://127.0.0.1:4848
```

The address is `https://<machine>.<tailnet>.ts.net:4848`, shown by `tailscale serve status`. Open it
on a phone in the same tailnet and install it: Chrome on Android offers "Install app", Safari on
iOS has Share, then "Add to Home Screen". The example has no login, so anyone in the tailnet can
read and write it. Never use `tailscale funnel` for it.

To take it down:

```sh
tailscale serve --https=4848 off
```

Then stop the app with Ctrl+C. If it runs in the background:
`kill $(lsof -t -iTCP:4848 -sTCP:LISTEN)`. Its data stays in `packages/example/data`.

A browser only gives a PWA its service worker and Web Locks over HTTPS or on localhost, so a
homelab server needs TLS in front of it.

Design: issue #1.

## License

[MIT](LICENSE).
