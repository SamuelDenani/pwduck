import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import {
  type IdempotencyStorage,
  type IdempotentOptions,
  idempotent,
  type Kept,
  type SqlDatabase,
  sqlIdempotency,
} from "./server.ts";

function setup(options: Partial<IdempotentOptions> = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const db: SqlDatabase = {
    all: (sql, ...params) => sqlite.prepare(sql).all(...params) as Record<string, unknown>[],
    transaction(work) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  let runs = 0;
  const handle = idempotent(
    ({ user }) => ({ status: 201, body: { run: ++runs, user }, headers: { "x-run": `${runs}` } }),
    sqlIdempotency(db),
    { user: "none", ...options },
  );
  return { handle, db, runs: () => runs };
}

const write = (body: BodyInit, key: string | null = "k", path = "/reports", user = "ana") =>
  new Request(`https://api.test${path}`, {
    method: "POST",
    body,
    headers: { ...(key === null ? {} : { "idempotency-key": key }), "x-user": user },
  });

test("repeats the reply without running again", async () => {
  const { handle, runs } = setup();
  const first = await handle(write("a"));
  const again = await handle(write("a"));
  expect(runs()).toBe(1);
  expect([first.status, again.status]).toEqual([201, 201]);
  expect(await again.json()).toEqual(await first.json());
  expect(again.headers.get("x-run")).toBe("1");
  expect(again.headers.get("content-type")).toBe("application/json");
});

test("the same key with another body or another path gets 422", async () => {
  const { handle, runs } = setup();
  await handle(write("a"));
  expect((await handle(write("b"))).status).toBe(422);
  expect((await handle(write("a", "k", "/other"))).status).toBe(422);
  expect(runs()).toBe(1);
});

test("a form is the same form, whatever its boundary", async () => {
  const { handle, runs } = setup();
  const form = (note: string) => {
    const data = new FormData();
    data.set("note", note);
    return data;
  };
  expect((await handle(write(form("late")))).status).toBe(201);
  expect((await handle(write(form("late")))).status).toBe(201);
  expect((await handle(write(form("early")))).status).toBe(422);
  expect(runs()).toBe(1);
});

test("a key belongs to the user who sent it", async () => {
  const { handle, runs } = setup({
    user: (request) => request.headers.get("x-user") || undefined,
  });
  const ana = await handle(write("a", "k", "/reports", "ana"));
  const bia = await handle(write("a", "k", "/reports", "bia"));
  expect([await ana.json(), await bia.json()]).toMatchObject([{ user: "ana" }, { user: "bia" }]);
  expect(runs()).toBe(2);
  expect((await handle(write("a", "k", "/reports", ""))).status).toBe(401);
});

test("forgets a key after 30 days", async () => {
  let at = 0;
  const { handle, runs } = setup({ now: () => at });
  await handle(write("a"));
  at = 30 * 24 * 60 * 60 * 1000 - 1;
  await handle(write("a"));
  expect(runs()).toBe(1);
  at += 1;
  await handle(write("a"));
  expect(runs()).toBe(2);
});

test("the handler gets the body read, and a request it can read again", async () => {
  const { db } = setup();
  let seen: unknown[] = [];
  const handle = idempotent(
    async ({ text, bytes, request }) => {
      seen = [text, bytes.length, await request.text()];
      return { status: 204 };
    },
    { run: async ({ fingerprint }, effect) => ({ fingerprint, reply: await effect(db) }) },
    { user: "none" },
  );
  const response = await handle(write("abc"));
  expect([response.status, await response.text()]).toEqual([204, ""]);
  expect(seen).toEqual(["abc", 3, "abc"]);
  const empty = new Request("https://api.test/reports", {
    method: "DELETE",
    headers: { "idempotency-key": "d" },
  });
  expect((await handle(empty)).status).toBe(204);
});

test("refuses a missing key and a body too large", async () => {
  const { handle, runs } = setup({ maxBodyBytes: 4 });
  expect((await handle(write("a", null))).status).toBe(400);
  expect((await handle(write("a", "x".repeat(201)))).status).toBe(400);
  expect((await handle(write("abcde"))).status).toBe(413);
  expect(runs()).toBe(0);
});

test("a synchronous storage refuses an asynchronous handler and keeps nothing", async () => {
  const { db } = setup();
  const onError = vi.fn();
  const handle = idempotent(
    async () => {
      throw new Error("too late to roll back");
    },
    // @ts-expect-error: it does not compile either
    sqlIdempotency(db),
    { user: "none", onError },
  );
  expect((await handle(write("a"))).status).toBe(500);
  expect(onError.mock.calls[0]?.[0].message).toContain("synchronous");
  expect(db.all("SELECT * FROM pwduck_idempotency")).toEqual([]);
});

test("works with an asynchronous storage", async () => {
  const kept = new Map<string, Kept>();
  const storage: IdempotencyStorage<void> = {
    async run({ user, key, fingerprint }, effect) {
      const found = kept.get(`${user}/${key}`);
      if (found) return found;
      const made = { fingerprint, reply: await effect() };
      kept.set(`${user}/${key}`, made);
      return made;
    },
  };
  let runs = 0;
  const handle = idempotent(
    async ({ text }) => {
      runs++;
      return text === "bad" ? { status: 409 } : { body: { ok: true } };
    },
    storage,
    { user: "none" },
  );
  expect((await handle(write("bad"))).status).toBe(409);
  expect(kept.size).toBe(0);
  expect((await handle(write("a"))).status).toBe(200);
  expect((await handle(write("a"))).status).toBe(200);
  expect(runs).toBe(2);
});

test("an asynchronous handler cannot write once its transaction is over", async () => {
  const { db } = setup();
  db.all("CREATE TABLE late (n INTEGER)");
  let failure: unknown;
  const handle = idempotent(
    async (_, tx: SqlDatabase) => {
      await null;
      try {
        tx.all("INSERT INTO late VALUES (1)");
      } catch (error) {
        failure = error;
      }
      return {};
    },
    // @ts-expect-error: what a caller without types could still pass
    sqlIdempotency(db),
    { user: "none", onError: () => {} },
  );
  expect((await handle(write("a"))).status).toBe(500);
  await vi.waitFor(() => expect(failure).toBeDefined());
  expect(db.all("SELECT * FROM late")).toEqual([]);
});

test.each([
  ["a body on a status without one", { status: 204, body: {} }],
  ["a header that cannot be sent", { headers: { "x-note": "\u2713" } }],
])("a reply with %s undoes the effect and keeps no key", async (_, bad) => {
  const { db } = setup();
  db.all("CREATE TABLE effects (n INTEGER)");
  const handle = idempotent(
    (__, tx) => {
      tx.all("INSERT INTO effects VALUES (1)");
      return bad;
    },
    sqlIdempotency(db),
    { user: "none", onError: () => {} },
  );
  expect((await handle(write("a"))).status).toBe(500);
  expect(db.all("SELECT * FROM effects")).toEqual([]);
  expect(db.all("SELECT * FROM pwduck_idempotency")).toEqual([]);
});
