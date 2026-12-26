import { createHomelabServer } from "@pwduck/homelab";
import { mutators } from "./mutators.ts";

export const homelab = (dist: string, dataDir: string, appVersion: string) =>
  createHomelabServer({ auth: "none", mutators, dataDir, staticDir: dist, appVersion });
