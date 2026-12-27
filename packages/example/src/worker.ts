import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { pwduckScope, routeSync } from "@pwduck/cloudflare";
import { mutators, scopes } from "./mutators.ts";

// Replaced by the bundler with the version of the built assets.
declare const APP_VERSION: string;

export const Scope = pwduckScope({ auth: "none", scopes, mutators, appVersion: APP_VERSION });

export default {
  fetch: (request: Request, env: { SCOPE: DurableObjectNamespace }) =>
    routeSync(request, env.SCOPE, scopes) ?? new Response(null, { status: 404 }),
};
