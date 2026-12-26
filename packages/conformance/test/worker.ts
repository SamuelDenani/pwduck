import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { pwduckScope, routeSync } from "@pwduck/cloudflare";
import { appOptions } from "../src/app.ts";

export const Scope = pwduckScope(appOptions);

export default {
  fetch: (request: Request, env: { SCOPE: DurableObjectNamespace }) =>
    routeSync(request, env.SCOPE) ?? new Response(null, { status: 404 }),
};
