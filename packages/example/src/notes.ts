// A plain HTTP API beside the sync, for what `@pwduck/http` is for. Both adapters serve this.
import { idempotent, type SqlDatabase, sqlIdempotency } from "@pwduck/http/server";

export type Note = { id: number; text: string };

/** Answers `/api/notes`, and nothing (undefined) for any other path. */
export function notesApi(db: SqlDatabase) {
  db.all("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)");
  const add = idempotent(
    ({ text }, tx) => {
      const { text: note } = JSON.parse(text) as { text?: unknown };
      if (typeof note !== "string" || !note.trim() || note.length > 200) {
        return { status: 400, body: { error: "recado vazio ou longo demais" } };
      }
      tx.all("INSERT INTO notes (text) VALUES (?)", note.trim());
      return { status: 201 };
    },
    sqlIdempotency(db),
    // The example has no login.
    { user: "none" },
  );

  return (request: Request) => {
    if (new URL(request.url).pathname !== "/api/notes") return;
    if (request.method === "POST") return add(request);
    if (request.method !== "GET") return new Response(null, { status: 405 });
    return Response.json(db.all("SELECT id, text FROM notes ORDER BY id DESC LIMIT 20"));
  };
}
