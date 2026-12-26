import { cp } from "node:fs/promises";
import { buildServiceWorker } from "@pwduck/sw/build";
import { rolldown } from "rolldown";

const path = (relative: string) => new URL(relative, import.meta.url).pathname;

/** Builds the app into `dist` and returns its version. */
export async function build(dist: string) {
  await cp(path("../public"), dist, { recursive: true });
  const bundle = await rolldown({ input: path("./app.ts"), platform: "browser" });
  await bundle.write({ file: `${dist}/app.js`, format: "es" });
  await bundle.close();
  return (await buildServiceWorker(dist)).version;
}
