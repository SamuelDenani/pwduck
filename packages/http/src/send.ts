import { describe, type HttpError, retryAfter, statusError } from "./errors.ts";

export type SendOptions = {
  fetch: (request: Request) => Promise<Response>;
  timeoutMs: number;
  credentials: RequestCredentials;
  user: string | null;
};

export type Sent =
  /** A success status. The body is read in full, so the timeout covers it too. */
  | { type: "response"; status: number; headers: Headers; body: ArrayBuffer }
  | { type: "failed"; error: HttpError; retryAt?: number; detail?: string }
  /** The app gave up, so this says nothing about the server. */
  | { type: "cancelled" };

/** How much of an error body is kept as the reason a write was rejected. */
const REASON_LIMIT = 500;

async function reasonOf(response: Response) {
  // An HTML error page is noise, not a reason.
  if (response.headers.get("content-type")?.includes("text/html")) return;
  const text = (await response.text()).trim();
  return text ? text.slice(0, REASON_LIMIT) : undefined;
}

export async function send(
  request: Request,
  options: SendOptions,
  stop: AbortSignal,
): Promise<Sent> {
  if (options.user === null && request.headers.has("authorization")) {
    const message = "a request with credentials needs a user in createHttp";
    return { type: "failed", error: { kind: "request", message } };
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs);
  const cancelled = () => request.signal.aborted || stop.aborted;
  try {
    if (cancelled()) return { type: "cancelled" };
    const response = await options.fetch(
      new Request(request, {
        credentials: options.credentials,
        signal: AbortSignal.any([request.signal, stop, timeout.signal]),
      }),
    );
    // Only writes ask not to follow one. A browser hides the status and says `opaqueredirect`.
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      const message = "the server answered with a redirect";
      return { type: "failed", error: { kind: "parse", message } };
    }
    if (response.ok) {
      const body = await response.arrayBuffer();
      return { type: "response", status: response.status, headers: response.headers, body };
    }
    const retryAt = retryAfter(response.headers, Date.now());
    const detail = await reasonOf(response).catch(() => undefined);
    return {
      type: "failed",
      error: statusError(response.status),
      ...(retryAt === undefined ? {} : { retryAt }),
      ...(detail === undefined ? {} : { detail }),
    };
  } catch (error) {
    if (cancelled()) return { type: "cancelled" };
    const message = timeout.signal.aborted ? "timeout" : describe(error);
    return { type: "failed", error: { kind: "connection", message } };
  } finally {
    clearTimeout(timer);
  }
}

/** A fresh `Response` over the body that was read, for the app's `parse`. */
export const responseOf = ({ status, headers, body }: Extract<Sent, { type: "response" }>) =>
  new Response(status === 204 || status === 205 ? null : body, { status, headers });
