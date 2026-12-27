import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createHomelabServer } from "./index.ts";
import { serveFile } from "./static.ts";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pwduck-static-"));
  await mkdir(join(dir, "app"));
  await writeFile(join(dir, "app", "index.html"), "<p>oi");
  await writeFile(join(dir, "app", "data.bin"), "1");
  await writeFile(join(dir, "secret"), "no");
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const get = (path: string, method = "GET") =>
  serveFile(join(dir, "app"), new Request(`http://host${path}`, { method }));

test("serves files of the app and nothing outside it", async () => {
  const index = await get("/");
  expect(index.headers.get("content-type")).toContain("text/html");
  expect(await index.text()).toBe("<p>oi");
  expect((await get("/data.bin")).headers.get("content-type")).toBe("application/octet-stream");
  for (const path of ["/..%2Fsecret", "/%2e%2e%2fsecret", "/missing", "/%"]) {
    expect((await get(path)).status).toBe(404);
  }
  expect((await get("/", "POST")).status).toBe(404);
});

test("the server serves the app next to the sync path", async () => {
  const server = createHomelabServer({
    auth: "none",
    scopes: ["gate"],
    mutators: {},
    dataDir: join(dir, "data"),
    staticDir: join(dir, "app"),
  });
  const port = await server.listen(0);
  expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("<p>oi");
  expect((await fetch(`http://127.0.0.1:${port}/sync/gate`)).status).toBe(426);
  await server.close();
});
