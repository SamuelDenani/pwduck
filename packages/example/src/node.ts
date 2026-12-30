import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createNodeServer, openDatabase } from "@pwduck/node";
import { mutators, scopes } from "./mutators.ts";
import { notesApi } from "./notes.ts";

export function nodeServer(dist: string, dataDir: string, appVersion: string) {
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(join(dataDir, "notes.db"));
  const server = createNodeServer({
    auth: "none",
    scopes,
    mutators,
    dataDir,
    staticDir: dist,
    appVersion,
    routes: notesApi(db),
  });
  return {
    listen: server.listen,
    async close() {
      await server.close();
      db.close();
    },
  };
}
