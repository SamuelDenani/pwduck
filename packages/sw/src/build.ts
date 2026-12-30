import { readdir, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join, relative, sep } from "node:path";
import { digest, type Manifest } from "./worker.ts";

const GENERATED = ["sw.js", "version.json"];

/**
 * The worker next to this file: `worker.js` once published, since Node does not strip types inside
 * node_modules, and `worker.ts` in this repository.
 */
async function workerSource() {
  const typed = import.meta.url.endsWith(".ts");
  const file = new URL(typed ? "./worker.ts" : "./worker.js", import.meta.url);
  const source = await readFile(file, "utf8");
  return typed ? stripTypeScriptTypes(source) : source;
}

const hashOf = (text: string | Buffer) => digest(new Uint8Array(Buffer.from(text)).buffer);

/**
 * Run after the app is built into `dir`. Writes `sw.js`, with the hashed file list inside so the
 * browser sees a new worker when anything changes, and `version.json` for the app and server.
 */
export async function buildServiceWorker(dir: string): Promise<Manifest> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(dir, file).split(sep).join("/");
    if (GENERATED.includes(path)) continue;
    // Static hosts serve `x/index.html` as `x/` and redirect the long form.
    const url = encodeURI(`/${path.replace(/(^|\/)index\.html$/, "$1")}`);
    files[url] = await hashOf(await readFile(file));
  }

  const worker = (await workerSource()).replace(/^export /gm, "");
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  // The worker is part of the version, so two versions never share a cache.
  const version = (await hashOf(JSON.stringify(sorted) + worker)).slice(0, 16);

  const versionFile = JSON.stringify({ version });
  await writeFile(join(dir, "version.json"), versionFile);
  const manifest = {
    version,
    files: { ...sorted, "/version.json": await hashOf(versionFile) },
  };
  await writeFile(join(dir, "sw.js"), `${worker}\nstart(self, ${JSON.stringify(manifest)});\n`);
  return manifest;
}
