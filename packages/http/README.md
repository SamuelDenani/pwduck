# @pwduck/http

Saved reads and queued writes for any HTTP API, from the page. For a front end hosted apart from
its back end: when the back end is unreachable, what was read stays on screen and what was written
waits on disk.

It works around `fetch`, one request at a time. It does not replace the global `fetch`, does not
touch a service worker and does not depend on the rest of PWDuck. Not published on npm yet.

Use `@pwduck/client` when the back end is PWDuck and the data changes live. Use this when the API
already exists, belongs to someone else or is a plain read. There is no order between the two
queues, so actions that depend on each other go through the same one, and the same data should not
come both ways.

## Reads

```ts
import { createHttp } from "@pwduck/http";

const http = await createHttp({ name: "bus", user: null });

const live = http.query({
  key: ["live", line],
  request: () => new Request(`${API}/lines/${line}/positions`),
  parse: async (response) => Positions.parse(await response.json()),
  maxAgeMs: 10 * 60 * 1000,
});

live.subscribe(({ data, savedAt, source, error }) => {
  // source: "network" or "saved". data is undefined once older than maxAgeMs.
});

await live.refetch();
```

A query is fetched when someone subscribes, when the app comes back to the front, when the `online`
event fires and when you call `refetch`. There is no polling.

`parse` turns the `Response` into the data, and the data is what gets saved. Throw when the body is
not what you expect: a login page also answers 200. When the shape of the data changes, change the
`key`.

## Writes

```ts
const report = http.mutation({
  name: "report",
  request: ({ line, note }: Report) =>
    new Request(`${API}/reports`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ line, note }),
    }),
  idempotent: true,
  invalidates: [["reports"]],
});

await report.enqueue({ line: "7", note: "late" }); // resolves once on disk
await http.pending(); // waiting and rejected writes
http.subscribe(() => {}); // the queue changed, here or in another tab
```

Only `name` and the arguments go to disk, so register the same mutations every time the app opens,
in every tab. `request` runs on each attempt, with the login of the moment, and must build the same
body from the same arguments. Do not send a password through a mutation: arguments are stored.

A pending write does not change the saved data. Show it as sending; the queries under `invalidates`
are fetched again once the server confirms.

`idempotent: true` is required: after a timeout there is no telling whether the write arrived. Every
attempt carries the same `Idempotency-Key`. Writes go out in order, one tab at a time, and the order
holds for each origin, so one server being down does not hold back another. A write that cannot be
built (its name is not registered, or `request` throws) holds its origin, or every origin if it was
never tried, until it can be or `dismiss(id)` drops it.

A write endpoint answers without redirecting. A redirect keeps the write queued, because following
one can turn a `POST` into a `GET` that succeeds without having written anything.

A write is rejected, and stays in `pending()` until `dismiss(id)`, when it gets a 4xx, five 500
answers, or is older than `expiresMs` (29 days at most and by default).

## What happens on an error

| Answer                                                     | Read                       | Write                        |
| ---------------------------------------------------------- | -------------------------- | ---------------------------- |
| No answer, timeout (10 s), 502, 503, 504, 520 to 524, 530  | saved data and `error`     | waits and retries            |
| 408, 425, 429                                              | same, after `Retry-After`  | same, after `Retry-After`    |
| Success that fails `parse` (HTML, for a write without one) | saved data and `error`     | stays queued with `error`    |
| 401                                                        | `error`, saved data erased | paused until `http.resume()` |
| 403                                                        | `error`, saved data erased | rejected                     |
| Other 4xx                                                  | saved data and `error`     | rejected with the reason     |
| 500 and the other 5xx                                      | saved data and `error`     | 5 attempts, then rejected    |

Aborting the signal of your own `Request` is not an error and does not count.

## What is kept

- Reads are saved under the `key`, never the URL: at most 200, of at most 1 MB each, dropping the
  least recently used. Expired ones are deleted.
- A `no-store` answer is shown and not saved.
- Headers, cookies and tokens are not stored. What `parse` returns is, and so are the arguments of a
  write and the text a server rejects it with. Do not make login requests through this package.
- `credentials` is `omit` unless you say otherwise. With credentials, or an `Authorization` header,
  `user` is required, and each user has a database of their own.
- One user per `name` is logged in at a time: the last `createHttp` with a user, or `resume()`, in
  any tab. A tab still open for another user sends nothing and its queries answer `unauthorized`,
  so their writes wait for them instead of going out with someone else's cookies.
- `http.clear()` erases everything of the current user and resolves with the writes it dropped.
  `http.close()` releases the database, for example before switching users.

## The server side

`@pwduck/http/server` runs a write once for each key. It takes a `Request` and returns a
`Response`, so it fits a Worker or any server that speaks those.

```ts
import { idempotent, sqlIdempotency } from "@pwduck/http/server";
import { openDatabase } from "@pwduck/node";

const db = openDatabase("app.sqlite");

export const report = idempotent(
  ({ text, user }, tx) => {
    const { line, note } = JSON.parse(text);
    tx.all("INSERT INTO reports VALUES (?, ?, ?)", user, line, note);
    return { status: 201, body: { line } };
  },
  sqlIdempotency(db),
  { user: (request) => userOf(request) }, // or "none", written out
);
```

The effect, the key, the user and the reply commit together, and are kept for 30 days. The same key
with another body gets 422. A reply of 400 or more rolls the handler's writes back and is not kept.

`sqlIdempotency` works on `node:sqlite` and on a Durable Object's SQLite, and needs a synchronous
handler (typed as `SyncHandler`): an `async` one does not compile. For a database with asynchronous transactions, implement `IdempotencyStorage`: one `run`
method that looks the key up, runs the effect and saves the reply in one transaction, with the user
and key unique.

With the front end on another origin, CORS is up to your server: allow the `Idempotency-Key`
header, and send `Access-Control-Expose-Headers: Retry-After` if you use it.
