/**
 * Why a read or a write did not go through.
 *
 * - `connection`: the server was not reached, or said to come back later.
 * - `unauthorized`: the login is missing or over (401).
 * - `client`: any other 4xx.
 * - `server`: 500 and the other 5xx that do not mean "unreachable".
 * - `parse`: an answer that is not the API's: a success with a body that is not what was expected,
 *   or a redirect in place of the answer to a write.
 * - `request`: the request could not be built. A bug in the app, or in its login refresh.
 */
export type HttpError = {
  kind: "connection" | "unauthorized" | "client" | "server" | "parse" | "request";
  status?: number;
  message: string;
};

// Gateways and tunnels answer these when the server behind them is gone. 408, 425 and 429 ask to
// try again later.
const UNREACHABLE = new Set([408, 425, 429, 502, 503, 504, 520, 521, 522, 523, 524, 530]);

export function statusError(status: number): HttpError {
  const kind =
    status === 401
      ? "unauthorized"
      : UNREACHABLE.has(status)
        ? "connection"
        : status >= 400 && status < 500
          ? "client"
          : "server";
  return { kind, status, message: `HTTP ${status}` };
}

export const describe = (error: unknown) => (error instanceof Error ? error.message : `${error}`);

/** When `Retry-After` allows the next attempt, as a timestamp. */
export function retryAfter(headers: Headers, now: number) {
  const value = headers.get("retry-after")?.trim();
  if (!value) return;
  const at = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}
