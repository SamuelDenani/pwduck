import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { buildServiceWorker } from "@pwduck/sw/build";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { build } from "../src/build.ts";
import { nodeServer } from "../src/node.ts";

type Server = { stop(): Promise<unknown> };
type Start = (dist: string, data: string, version: string, port: number) => Promise<Server>;

const adapters: { name: string; port: number; start: Start }[] = [
  {
    name: "node",
    port: 4810,
    async start(dist, data, version, port) {
      const server = nodeServer(dist, data, version);
      await server.listen(port);
      return { stop: () => server.close() };
    },
  },
  {
    name: "cloudflare",
    port: 4811,
    async start(dist, data, version, port) {
      const bundle = await rolldown({
        input: new URL("../src/worker.ts", import.meta.url).pathname,
        transform: { define: { APP_VERSION: JSON.stringify(version) } },
      });
      const script = (await bundle.generate({ format: "es" })).output[0].code;
      await bundle.close();
      const runtime = new Miniflare(
        convertV4MiniflareOptions({
          port,
          modules: true,
          script,
          compatibilityDate: "2026-12-01",
          durableObjects: {
            SCOPE: { className: "Scope", useSQLite: true },
            NOTES: { className: "Notes", useSQLite: true },
          },
          resourcePersistencePath: data,
          assets: { directory: dist, routerConfig: { has_user_worker: true } },
        }),
      );
      await runtime.ready;
      return { stop: () => runtime.dispose() };
    },
  },
];

for (const adapter of adapters) {
  test(`${adapter.name}: acts offline, reopens, reconnects and applies once`, async () => {
    const root = await mkdtemp(join(tmpdir(), "pwduck-e2e-"));
    const dist = join(root, "dist");
    const data = join(root, "data");
    const url = `http://127.0.0.1:${adapter.port}/`;
    let version = await build(dist);
    let server: Server | undefined;
    const contexts: BrowserContext[] = [];

    const start = async () => {
      server = await adapter.start(dist, data, version, adapter.port);
    };
    const stop = async () => {
      await server?.stop();
      server = undefined;
    };
    /** A browser with its own disk, so closing it is closing the app. */
    async function open(profile: string) {
      const context = await chromium.launchPersistentContext(join(root, profile), {
        // Lets a machine with another Chromium build run the test without downloading one.
        ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
      });
      contexts.push(context);
      const page = context.pages()[0] ?? (await context.newPage());
      await page.goto(url);
      return { context, page };
    }

    const parcels = (page: Page) => page.getByRole("list", { name: "Encomendas" });
    const unit = (page: Page, value: string) =>
      parcels(page)
        .getByRole("listitem")
        .filter({ hasText: `Unidade ${value}` });
    async function register(page: Page, value: string) {
      await page.getByLabel("Unidade").fill(value);
      await page.getByRole("button", { name: "Registrar" }).click();
    }
    const notes = (page: Page) => page.getByRole("list", { name: "Recados" });
    const note = (page: Page, text: string) =>
      notes(page).getByRole("listitem").filter({ hasText: text });
    async function jot(page: Page, text: string) {
      await page.getByLabel("Recado", { exact: true }).fill(text);
      await page.getByRole("button", { name: "Anotar" }).click();
    }
    const confirmed = (page: Page) =>
      expect(page.getByText("esperando confirmação")).toHaveCount(0, { timeout: 20_000 });

    try {
      await start();
      // Before the app runs, the form cannot be sent.
      const bare = await chromium.launch(
        process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
      );
      const still = await bare.newPage({ javaScriptEnabled: false });
      await still.goto(url);
      await expect(still.getByRole("button", { name: "Registrar" })).toBeDisabled();
      await expect(still.getByRole("button", { name: "Anotar" })).toBeDisabled();
      await bare.close();
      let { context, page } = await open("desk");
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await expect(page.getByText("conectado")).toBeVisible();
      await register(page, "101");
      await expect(unit(page, "101").getByRole("button", { name: "Entregar" })).toBeVisible();
      await jot(page, "portão emperrado");
      await expect(note(page, "portão emperrado")).toHaveText("portão emperrado");

      // Offline: the server is gone, for HTTP and for the socket.
      await stop();
      await expect(page.getByText("sem conexão")).toBeVisible();
      await register(page, "102");
      await expect(page.getByText("ações esperando confirmação: 1")).toBeVisible();
      await expect(unit(page, "102")).toContainText("enviando");
      await jot(page, "lâmpada queimada");
      await expect(note(page, "lâmpada queimada")).toContainText("enviando");

      await context.close();
      ({ context, page } = await open("desk"));
      await expect(unit(page, "101")).toHaveCount(1);
      await expect(unit(page, "102")).toContainText("enviando");
      // The saved read is still there, and so is the waiting write.
      await expect(note(page, "portão emperrado")).toHaveCount(1);
      await expect(note(page, "lâmpada queimada")).toContainText("enviando");
      await expect(page.getByText("mostrando os recados salvos")).toBeVisible();

      await start();
      await confirmed(page);
      await expect(unit(page, "102").getByRole("button", { name: "Entregar" })).toBeVisible();
      const { page: other } = await open("phone");
      await expect(unit(other, "102")).toHaveCount(1);
      await expect(unit(other, "101")).toHaveCount(1);
      await expect(parcels(other).getByRole("listitem")).toHaveCount(2);
      // Applied once.
      await expect(note(page, "lâmpada queimada")).toHaveText("lâmpada queimada", {
        timeout: 20_000,
      });
      await expect(notes(other).getByRole("listitem")).toHaveText([
        "lâmpada queimada",
        "portão emperrado",
      ]);

      // A rejection shows its reason until dismissed.
      await register(page, "abc");
      await expect(page.getByText("Unidade abc: unidade inválida")).toBeVisible();
      await page.getByRole("button", { name: "Dispensar" }).click();
      await expect(page.getByText("unidade inválida")).toHaveCount(0);

      // Two tabs: what one does, the other shows.
      const tab = await context.newPage();
      // A slow start: what is typed meanwhile must not be lost.
      await tab.addInitScript(() => {
        const workers = navigator.serviceWorker;
        const register = workers.register.bind(workers);
        workers.register = async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          return register(...args);
        };
      });
      await tab.goto(url);
      await register(tab, "103");
      await expect(unit(page, "103").getByRole("button", { name: "Entregar" })).toBeVisible();
      await expect(unit(tab, "103")).toHaveCount(1);
      await tab.close();

      // A new deploy reaches the open app and is applied on request.
      await stop();
      await appendFile(join(dist, "index.html"), "<p>versão nova</p>\n");
      version = (await buildServiceWorker(dist)).version;
      await start();
      await page.getByRole("button", { name: "Atualizar para a nova versão" }).click({
        timeout: 30_000,
      });
      await expect(page.getByText("versão nova", { exact: true })).toBeVisible();
    } finally {
      for (const context of contexts) await context.close();
      await stop();
      await rm(root, { recursive: true, force: true });
    }
  });
}
