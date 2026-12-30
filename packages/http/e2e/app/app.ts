// A front end served from one origin, reading and writing on another.
import { createHttp, type QueryState } from "../../src/index.ts";

const params = new URLSearchParams(location.search);
const back = "http://127.0.0.1:4821";
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const list = (id: string, texts: string[]) =>
  element(id).replaceChildren(
    ...texts.map((text) => Object.assign(document.createElement("li"), { textContent: text })),
  );

const statusOf = ({ source, error }: QueryState<unknown>) =>
  [source ?? "nothing", error?.kind].filter(Boolean).join(", ");

async function main() {
  const http = await createHttp({
    name: "bus",
    user: null,
    timeoutMs: 2000,
    retryMs: 200,
    maxRetryMs: 1000,
  });
  const read = <T>(path: string, maxAgeMs: number) =>
    http.query({
      key: [path],
      request: () => new Request(`${back}/${path}`),
      parse: (response) => response.json() as Promise<T>,
      maxAgeMs,
    });

  read<string[]>("lines", 30 * 24 * 60 * 60 * 1000).subscribe((state) => {
    element("lines-status").textContent = statusOf(state);
    list("lines", state.data ?? []);
  });
  read<string>("positions", Number(params.get("live") ?? 600_000)).subscribe((state) => {
    element("positions").textContent = state.data ?? "no live signal";
  });
  read<string[]>("reports", 60_000).subscribe((state) => list("received", state.data ?? []));

  const report = http.mutation({
    name: "report",
    request: ({ line }: { line: string }) =>
      new Request(`${back}/reports`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ line }),
      }),
    idempotent: true,
    invalidates: [["reports"]],
  });

  const render = async () =>
    list(
      "waiting",
      (await http.pending()).map((write) => {
        const { line } = write.args as { line: string };
        return write.status === "rejected"
          ? `rejected: ${line} (${write.reason})`
          : `sending: ${line}`;
      }),
    );
  http.subscribe(render);
  await render();

  element<HTMLFormElement>("report").addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    report.enqueue({ line: String(new FormData(form).get("line")) });
    form.reset();
  });
  document.body.dataset.ready = "yes";
}

main();
