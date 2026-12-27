import { createHomelabServer } from "@pwduck/homelab";
import { mutators, scopes } from "./mutators.ts";

export const homelab = (dist: string, dataDir: string, appVersion: string) =>
  createHomelabServer({ auth: "none", scopes, mutators, dataDir, staticDir: dist, appVersion });
