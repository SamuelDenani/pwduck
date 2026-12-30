// The notes on the page: read with a query, written with a mutation.
import { createHttp } from "@pwduck/http";
import { element, item } from "./dom.ts";
import type { Note } from "./notes.ts";

const DAY = 24 * 60 * 60 * 1000;

export async function startBoard() {
  // Short on purpose, so the example reconnects quickly.
  const http = await createHttp({ name: "gate", user: null, maxRetryMs: 2000 });
  const notes = http.query({
    key: ["notes"],
    request: () => new Request("/api/notes"),
    async parse(response) {
      const body: unknown = await response.json();
      if (!Array.isArray(body)) throw new Error("not a list of notes");
      return body as Note[];
    },
    maxAgeMs: DAY,
  });
  const add = http.mutation({
    name: "note",
    request: (text: string) =>
      new Request("/api/notes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      }),
    idempotent: true,
    invalidates: [["notes"]],
  });

  let saved: Note[] = [];
  let offline = false;

  async function render() {
    const writes = await http.pending();
    element("notes-status").textContent = offline
      ? "mostrando os recados salvos neste aparelho"
      : "";
    element("notes").replaceChildren(
      ...writes.map((write) => {
        const text = write.args as string;
        if (write.status === "pending") return item(text, undefined, "enviando");
        const dismiss = () => http.dismiss(write.id);
        return item(`${text}: ${write.reason}`, { label: "Dispensar", run: dismiss });
      }),
      ...saved.map((note) => item(note.text)),
    );
  }

  const form = element<HTMLFormElement>("note-form");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = element<HTMLInputElement>("note");
    const text = input.value.trim();
    if (!text) return;
    add.enqueue(text);
    input.value = "";
  });
  form.querySelector("button")?.removeAttribute("disabled");
  http.subscribe(render);
  notes.subscribe(({ data, error }) => {
    saved = data ?? [];
    offline = error !== undefined && data !== undefined;
    render();
  });

  return { refresh: () => notes.refetch() };
}
