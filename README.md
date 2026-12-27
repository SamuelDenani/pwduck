# PWDuck

An offline-first PWA framework: a permanent WebSocket connection (with SSE as fallback), a local action queue and a pessimistic app.

One core and two adapters, Cloudflare and homelab, in the spirit of Next.js.

## Packages

| Package               | What it is                                                           |
| --------------------- | -------------------------------------------------------------------- |
| `@pwduck/protocol`    | Frames, validation, version and close codes                          |
| `@pwduck/client`      | Outbox and local store (IndexedDB), sync loop, transports, multi tab |
| `@pwduck/sw`          | Service worker with hashed precache and updates                      |
| `@pwduck/server`      | Platform independent core: dedup, mutators, change log, auth, SSE    |
| `@pwduck/homelab`     | Node process with SQLite                                             |
| `@pwduck/cloudflare`  | Durable Object adapter                                               |
| `@pwduck/conformance` | The suite both adapters pass                                         |
| `@pwduck/example`     | Small app with no UI framework                                       |

## Development

Node 24 and pnpm.

```sh
pnpm install
pnpm typecheck && pnpm lint && pnpm test
pnpm exec playwright install chromium
pnpm e2e
```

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

A browser only gives a PWA its service worker and Web Locks over HTTPS or on localhost, so a
homelab server needs TLS in front of it.

Design: issue #1.
