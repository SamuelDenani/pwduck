import { createNodeServer } from "@pwduck/node";
import { mutators, scopes } from "./mutators.ts";

export const nodeServer = (dist: string, dataDir: string, appVersion: string) =>
  createNodeServer({ auth: "none", scopes, mutators, dataDir, staticDir: dist, appVersion });
