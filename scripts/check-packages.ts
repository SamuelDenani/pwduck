// Packs the public packages and installs the .tgz files in an empty project, which then imports,
// runs and typechecks them. This is what someone installing from npm would get. Needs `pnpm build`.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PUBLIC = ["client", "cloudflare", "http", "node", "protocol", "server", "sw"];

const root = join(import.meta.dirname, "..");
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const run = (cwd: string, command: string, ...args: string[]) =>
  execFileSync(command, args, { cwd, stdio: "inherit" });

const manifests = await Promise.all(
  (await readdir(join(root, "packages"))).map((name) =>
    json(join(root, "packages", name, "package.json")),
  ),
);
const versions = new Set(manifests.map((manifest) => manifest.version));
if (versions.size !== 1) throw new Error(`packages have several versions: ${[...versions]}`);

const work = await mkdtemp(join(tmpdir(), "pwduck-packages-"));
try {
  const dependencies: Record<string, string> = {};
  for (const name of PUBLIC) {
    const folder = join(root, "packages", name);
    run(folder, "pnpm", "pack", "--pack-destination", work);
    const file = `pwduck-${name}-${[...versions][0]}.tgz`;
    if (!existsSync(join(work, file))) throw new Error(`${name} was not packed`);
    dependencies[`@pwduck/${name}`] = `file:./${file}`;
  }

  const { devDependencies } = await json(join(root, "package.json"));
  const tools = ["typescript", "@types/node", "vitest", "fake-indexeddb"];
  const manifest = {
    name: "consumer",
    private: true,
    type: "module",
    dependencies,
    devDependencies: Object.fromEntries(tools.map((tool) => [tool, devDependencies[tool]])),
    // The packages depend on each other by version, which only exists here as a file.
    overrides: dependencies,
  };
  await writeFile(join(work, "package.json"), JSON.stringify(manifest, null, 2));
  await cp(join(root, "scripts", "consumer"), work, { recursive: true });
  run(work, "npm", "install", "--no-audit", "--no-fund");

  for (const name of PUBLIC) {
    const installed = join(work, "node_modules", "@pwduck", name);
    for (const file of ["README.md", "LICENSE", "dist"]) {
      if (!existsSync(join(installed, file))) throw new Error(`${name} has no ${file}`);
    }
    if (existsSync(join(installed, "src"))) throw new Error(`${name} ships its sources`);
  }

  run(work, process.execPath, "smoke.mjs");
  run(work, "npx", "vitest", "run");
  run(work, "npx", "tsc", "-p", "tsconfig.json");
  console.log(`${PUBLIC.length} packages installed from their .tgz and worked`);
} finally {
  await rm(work, { recursive: true, force: true });
}
