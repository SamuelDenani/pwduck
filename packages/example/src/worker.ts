import type { DurableObjectNamespace, DurableObjectState } from "@cloudflare/workers-types";
import { pwduckScope, routeSync } from "@pwduck/cloudflare";
import { mutators, scopes } from "./mutators.ts";
import { notesApi } from "./notes.ts";

// Replaced by the bundler with the version of the built assets.
declare const APP_VERSION: string;

export const Scope = pwduckScope({ auth: "none", scopes, mutators, appVersion: APP_VERSION });

/** One object holds every note. */
export class Notes {
  #api: ReturnType<typeof notesApi>;

  constructor(ctx: DurableObjectState) {
    this.#api = notesApi({
      all: (sql, ...params) => ctx.storage.sql.exec(sql, ...params).toArray(),
      transaction: (work) => ctx.storage.transactionSync(work),
    });
  }

  async fetch(request: Request) {
    return (await this.#api(request)) ?? new Response(null, { status: 404 });
  }
}

type Env = { SCOPE: DurableObjectNamespace; NOTES: DurableObjectNamespace };

export default {
  fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === "/api/notes") {
      const notes = env.NOTES.get(env.NOTES.idFromName("gate"));
      return notes.fetch(request as never) as unknown as Promise<Response>;
    }
    return routeSync(request, env.SCOPE, scopes) ?? new Response(null, { status: 404 });
  },
};
