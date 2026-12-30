import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { createBack, FRONT, startFront } from "./servers.ts";

test("reads stay and writes wait while the back is off, then apply once", async () => {
  const root = await mkdtemp(join(tmpdir(), "pwduck-http-e2e-"));
  const front = await startFront();
  const back = createBack(join(root, "back.sqlite"));
  const contexts: BrowserContext[] = [];

  /** A browser with its own disk, so closing it is closing the app. */
  async function open(live?: number) {
    const context = await chromium.launchPersistentContext(join(root, "profile"), {
      ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    });
    contexts.push(context);
    const page = context.pages()[0] ?? (await context.newPage());
    await visit(page, live);
    return { context, page };
  }
  async function visit(page: Page, live?: number) {
    await page.goto(live === undefined ? FRONT : `${FRONT}/?live=${live}`);
    await expect(page.locator("body[data-ready]")).toBeAttached();
  }

  const items = (page: Page, name: string) =>
    page.getByRole("list", { name }).getByRole("listitem");
  const status = (page: Page) => page.locator("#lines-status");
  const positions = (page: Page) => page.locator("#positions");
  async function report(page: Page, line: string) {
    await page.getByRole("textbox", { name: "Line" }).fill(line);
    await page.getByRole("button", { name: "Report" }).click();
  }

  try {
    await back.start();
    let { context, page } = await open();
    await expect(status(page)).toHaveText("network");
    await expect(items(page, "Lines")).toHaveText(["line 7", "line 8"]);
    await expect(positions(page)).toHaveText("bus 7 near the square");
    await report(page, "1");
    await expect(items(page, "Received")).toHaveText(["1"]);
    await expect(items(page, "Waiting")).toHaveCount(0);

    // Off: the front is still served, the saved reads show and the writes wait.
    await back.stop();
    await visit(page);
    await expect(status(page)).toHaveText("saved, connection");
    await expect(items(page, "Lines")).toHaveText(["line 7", "line 8"]);
    await expect(positions(page)).toHaveText("bus 7 near the square");
    await report(page, "2");
    await report(page, "3");
    await expect(items(page, "Waiting")).toHaveText(["sending: 2", "sending: 3"]);
    await expect(items(page, "Received")).toHaveText(["1"]);

    // Closing the app keeps both, and old positions leave the screen.
    await context.close();
    ({ context, page } = await open(1000));
    await expect(items(page, "Lines")).toHaveCount(2);
    await expect(items(page, "Waiting")).toHaveText(["sending: 2", "sending: 3"]);
    await expect(positions(page)).toHaveText("no live signal");

    // A tunnel with nothing behind it, with and without CORS headers on its error page.
    for (const mode of ["tunnel", "gateway"] as const) {
      back.mode = mode;
      await back.start();
      await visit(page);
      await expect(status(page)).toHaveText("saved, connection");
      await expect(items(page, "Waiting")).toHaveText(["sending: 2", "sending: 3"]);
      await back.stop();
    }

    // Back again, losing the answer to the first write after applying it.
    back.mode = "lose";
    const posts = back.posts;
    await back.start();
    await expect(items(page, "Waiting")).toHaveCount(0, { timeout: 20_000 });
    expect(back.reports()).toEqual(["1", "2", "3"]);
    expect(back.posts - posts).toBeGreaterThanOrEqual(3);
    await visit(page);
    await expect(status(page)).toHaveText("network");
    await expect(items(page, "Received")).toHaveText(["1", "2", "3"]);

    // Two tabs send from one queue.
    await back.stop();
    const tab = await context.newPage();
    await visit(tab);
    await report(page, "4");
    await report(tab, "5");
    await expect(items(page, "Waiting")).toHaveText(["sending: 4", "sending: 5"]);
    await expect(items(tab, "Waiting")).toHaveText(["sending: 4", "sending: 5"]);
    await back.start();
    await expect(items(tab, "Waiting")).toHaveCount(0, { timeout: 20_000 });
    await expect(items(page, "Waiting")).toHaveCount(0);
    await expect(items(page, "Received")).toHaveText(["1", "2", "3", "4", "5"]);
    expect(back.reports()).toEqual(["1", "2", "3", "4", "5"]);
  } finally {
    for (const context of contexts) await context.close();
    await back.dispose();
    await front.close();
    await rm(root, { recursive: true, force: true });
  }
});
