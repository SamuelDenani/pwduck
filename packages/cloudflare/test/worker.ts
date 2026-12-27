import type { DurableObjectNamespace } from "@cloudflare/workers-types";
import { type Mutator, Rejection } from "@pwduck/server";
import { pwduckScope, routeSync } from "../src/index.ts";

const mutators: Record<string, Mutator> = {
  add(context, args) {
    context.put(`item/${args as string}`, true);
  },
  half(context) {
    context.put("half", true);
    throw new Rejection("no");
  },
};

const scopes = ["gate", "garage", "sleepy", "evicted"];

export const Scope = pwduckScope({ auth: "none", scopes, mutators });

export default {
  fetch: (request: Request, env: { SCOPE: DurableObjectNamespace }) =>
    routeSync(request, env.SCOPE, scopes) ?? new Response(null, { status: 404 }),
};
