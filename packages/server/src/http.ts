import type { ConnectionState, Identity, Server } from "./server.ts";
import type { createSseHub } from "./sse.ts";

/** `none` leaves the scope open to whoever reaches it. It has to be said out loud. */
export type Auth =
  | "none"
  | {
      /** Reads the credential of a request: the cookie, or a header on the ticket request. */
      authenticate: (
        request: Request,
        scope: string,
      ) => Identity | undefined | Promise<Identity | undefined>;
      /** Other origins allowed in. They authenticate with a ticket, never with the cookie. */
      origins?: string[];
    };

/** What a server accepts, on any adapter. */
export type Access = {
  auth: Auth;
  /** The only scopes that exist. Any other name is refused before anything is created for it. */
  scopes: string[];
};

/** One scope, opened only once a request has earned it. */
export type ScopeHandle = {
  /** Whether anything was ever stored for this scope. */
  exists(): boolean;
  /** Creates the scope on first use. */
  open(): { server: Server; sse: ReturnType<typeof createSseHub> };
};

export const MAX_FRAME_BYTES = 1024 * 1024;

/** `/sync/<scope>` or `/sync/<scope>/ticket`. The scope is safe as a file and object name. */
export function parseSyncPath(pathname: string) {
  const match = /^\/sync\/([A-Za-z0-9_-]{1,64})(\/ticket)?$/.exec(pathname);
  return match && { scope: match[1] as string, ticket: match[2] !== undefined };
}

export type Handled =
  /** Accept the upgrade and start the connection with this state. */
  { websocket: ConnectionState } | { response: Response };

const reply = (status: number, headers: Record<string, string>, body: string | null = null) => ({
  response: new Response(body, { status, headers }),
});

async function readBody(request: Request) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of (request.body ?? []) as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_FRAME_BYTES) return undefined;
    chunks.push(chunk);
  }
  return new Blob(chunks as BlobPart[]).text();
}

/**
 * Everything that happens over HTTP, the same on every adapter. The caller has checked that the
 * scope is declared.
 */
export async function handleSync(
  request: Request,
  auth: Auth,
  scope: ScopeHandle,
): Promise<Handled> {
  const url = new URL(request.url);
  const path = parseSyncPath(url.pathname);
  if (!path) return reply(404, {});

  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? url.host;
  // Browsers leave Origin out of same origin GETs; other clients can send anything anyway.
  const sameOrigin = origin === null || URL.parse(origin)?.host === host;
  if (auth !== "none" && !sameOrigin && !auth.origins?.includes(origin)) return reply(403, {});
  const cors: Record<string, string> = sameOrigin
    ? {}
    : {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
        vary: "origin",
      };
  if (request.method === "OPTIONS") {
    return reply(204, {
      ...cors,
      "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "authorization, content-type",
    });
  }

  if (path.ticket) {
    if (auth === "none" || request.method !== "POST") return reply(404, cors);
    const identity = await auth.authenticate(request, path.scope);
    if (!identity) return reply(401, cors);
    const headers = { ...cors, "content-type": "application/json", "cache-control": "no-store" };
    return reply(200, headers, JSON.stringify(scope.open().server.issueTicket(identity)));
  }

  if (request.method === "POST") {
    const data = await readBody(request);
    if (data === undefined) return reply(413, cors);
    // A scope that was never stored has no streams.
    if (!scope.exists()) return reply(410, cors);
    return reply(scope.open().sse.post(url.searchParams.get("conn") ?? "", data), cors);
  }

  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const stream = request.method === "GET" && request.headers.get("accept") === "text/event-stream";
  if (!upgrade && !stream) return reply(426, cors);

  const identity =
    auth !== "none" && sameOrigin ? await auth.authenticate(request, path.scope) : undefined;
  // Without a login the only way in is a ticket, and a scope that was never stored issued none.
  if (auth !== "none" && !identity && !scope.exists()) return reply(401, cors);
  const state: ConnectionState = identity ? { identity } : {};
  if (upgrade) return { websocket: state };
  const response = scope.open().sse.open(state);
  for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
  return { response };
}
