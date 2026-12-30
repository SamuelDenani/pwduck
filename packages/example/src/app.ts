import {
  type Action,
  openStore,
  SseTransport,
  type SyncStatus,
  startSharedSync,
  uuidv7,
  WebSocketTransport,
  withFallback,
} from "@pwduck/client";
import { registerApp } from "@pwduck/sw";
import { startBoard } from "./board.ts";
import { element, item } from "./dom.ts";
import type { Parcel } from "./mutators.ts";

const address = `//${location.host}/sync/gate`;
const secure = location.protocol === "https:";

const unitOf = (action: Action) => (action.args as { unit?: string }).unit ?? "";

async function main() {
  const store = await openStore("gate");
  // Another tab is on a newer version, which owns the database now.
  store.onOutdated(() => location.reload());
  let status: SyncStatus = "connecting";

  async function render() {
    const actions = await store.actions();
    const waiting = actions.filter((a) => a.status !== "rejected");
    const parcels = await store.list("parcel/");

    element("status").textContent = status === "online" ? "conectado" : "sem conexão";
    element("pending").textContent =
      waiting.length === 0 ? "" : `ações esperando confirmação: ${waiting.length}`;
    element("parcels").replaceChildren(
      ...parcels.map(({ key, value }) => {
        const { unit, delivered } = value as Parcel;
        const id = key.slice("parcel/".length);
        const sending = waiting.some((a) => a.name === "deliver" && a.args === id);
        if (delivered) return item(`Unidade ${unit}`, undefined, "entregue");
        if (sending) return item(`Unidade ${unit}`, undefined, "enviando entrega");
        const deliver = () => store.enqueue("deliver", id);
        return item(`Unidade ${unit}`, { label: "Entregar", run: deliver });
      }),
      ...waiting
        .filter((a) => a.name === "add")
        .map((a) => item(`Unidade ${unitOf(a)}`, undefined, "enviando")),
    );
    element("rejected").replaceChildren(
      ...actions
        .filter((a) => a.status === "rejected")
        .map((a) =>
          item(`${unitOf(a) ? `Unidade ${unitOf(a)}` : "Entrega"}: ${a.lastError}`, {
            label: "Dispensar",
            run: () => store.dismiss(a.id),
          }),
        ),
    );
  }

  element<HTMLFormElement>("add").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = element<HTMLInputElement>("unit");
    const unit = input.value.trim();
    if (!unit) return;
    store.enqueue("add", { id: uuidv7(), unit });
    input.value = "";
  });
  element("add").querySelector("button")?.removeAttribute("disabled");
  store.subscribe(render);
  await render();
  const board = await startBoard();

  const app = await registerApp({
    onUpdateReady(reload) {
      const button = element<HTMLButtonElement>("update");
      button.hidden = false;
      button.addEventListener("click", reload, { once: true });
    },
  });
  const { version } = (await (await fetch("/version.json")).json()) as { version: string };

  startSharedSync({
    store,
    appVersion: version,
    // Short on purpose, so the example reconnects quickly.
    maxRetryMs: 2000,
    transport: withFallback(
      () => new WebSocketTransport(`${secure ? "wss" : "ws"}:${address}`),
      () => new SseTransport(`${location.protocol}${address}`),
    ),
    onStatus(next) {
      status = next;
      render();
      // The server is back: what others wrote meanwhile is not pushed over plain HTTP.
      if (next === "online") board.refresh();
    },
    onAppUpdate: () => app.check(),
  });
}

main();
