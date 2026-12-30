// Writes packages/<name>/dist with .js and .d.ts. One tsc run over every package, so their imports
// of each other stay as package names.
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const tsc = join(
  dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
  "bin/tsc",
);
const out = await mkdtemp(join(tmpdir(), "pwduck-build-"));

try {
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--outDir", out], {
    cwd: root,
    stdio: "inherit",
  });
  for (const name of await readdir(out)) {
    const dist = join(root, "packages", name, "dist");
    await rm(dist, { recursive: true, force: true });
    await cp(join(out, name, "src"), dist, { recursive: true });
    for (const file of await readdir(dist, { recursive: true })) {
      if (!file.endsWith(".d.ts")) continue;
      // tsc rewrites `./x.ts` to `./x.js` in the code, not in the declarations.
      const path = join(dist, file);
      const source = await readFile(path, "utf8");
      await writeFile(path, source.replace(/(["']\.{1,2}\/[^"']*)\.ts(["'])/g, "$1.js$2"));
    }
  }
} finally {
  await rm(out, { recursive: true, force: true });
}
