export const PROTOCOL_VERSION = 1;

/** The server takes the current version and the previous one, so a queue survives a deploy. */
export function isSupportedVersion(version: number): boolean {
  return version >= Math.max(1, PROTOCOL_VERSION - 1) && version <= PROTOCOL_VERSION;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type Entry = { key: string; value: Json };
export type Change = ({ op: "put" } & Entry) | { op: "del"; key: string };

export type ClientFrame =
  | {
      type: "hello";
      clientId: string;
      protocolVersion: number;
      appVersion: string;
      cursor: number;
      pending: number;
      ticket?: string;
      /** The client takes a snapshot in parts. */
      parts?: boolean;
    }
  | {
      type: "command";
      id: string;
      name: string;
      args: Json;
      clientTime: number;
      expectedVersion?: number;
    }
  | { type: "auth"; ticket: string }
  | { type: "ping" }
  | { type: "pong" };

export type ServerFrame =
  | { type: "welcome"; mode: "resume" | "snapshot" }
  | { type: "ack"; id: string; status: "applied"; seq: number }
  | { type: "ack"; id: string; status: "rejected"; reason: string }
  | { type: "patch"; seq: number; changes: Change[] }
  /**
   * The whole state at `seq`. `more` says other parts follow on the same connection, and nothing is
   * complete until the one without it.
   */
  | { type: "snapshot"; seq: number; entries: Entry[]; more?: boolean }
  | { type: "appUpdate"; appVersion: string }
  | { type: "reauth"; expiresAt: number }
  | { type: "ping" }
  | { type: "pong" };

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

type Check = (value: unknown) => boolean;
type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null;
const str: Check = (v) => typeof v === "string" && v !== "";
const int: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const bool: Check = (v) => typeof v === "boolean";
// Anything JSON.parse produced is valid JSON; only a missing field is not.
const json: Check = (v) => v !== undefined;
const optional =
  (check: Check): Check =>
  (v) =>
    v === undefined || check(v);
const shape =
  (fields: Record<string, Check>): Check =>
  (v) =>
    isObject(v) && Object.entries(fields).every(([key, check]) => check(v[key]));
const listOf =
  (check: Check): Check =>
  (v) =>
    Array.isArray(v) && v.every(check);

const entry = shape({ key: str, value: json });
const change: Check = (v) =>
  isObject(v) && (v.op === "put" ? entry(v) : v.op === "del" && str(v.key));
const empty = shape({});

const clientFrames = {
  hello: shape({
    clientId: str,
    protocolVersion: int,
    appVersion: str,
    cursor: int,
    pending: int,
    ticket: optional(str),
    parts: optional(bool),
  }),
  command: shape({
    id: str,
    name: str,
    args: json,
    clientTime: int,
    expectedVersion: optional(int),
  }),
  auth: shape({ ticket: str }),
  ping: empty,
  pong: empty,
} satisfies Record<ClientFrame["type"], Check>;

const serverFrames = {
  welcome: shape({ mode: (v) => v === "resume" || v === "snapshot" }),
  ack: (v) =>
    isObject(v) &&
    str(v.id) &&
    (v.status === "applied" ? int(v.seq) : v.status === "rejected" && str(v.reason)),
  patch: shape({ seq: int, changes: listOf(change) }),
  snapshot: shape({ seq: int, entries: listOf(entry), more: optional(bool) }),
  appUpdate: shape({ appVersion: str }),
  reauth: shape({ expiresAt: int }),
  ping: empty,
  pong: empty,
} satisfies Record<ServerFrame["type"], Check>;

function decode(frames: Record<string, Check>, text: string): unknown {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    throw new ProtocolError("frame is not valid JSON");
  }
  if (!isObject(frame) || typeof frame.type !== "string" || !Object.hasOwn(frames, frame.type)) {
    throw new ProtocolError("unknown frame type");
  }
  if (!frames[frame.type]?.(frame)) throw new ProtocolError(`invalid ${frame.type} frame`);
  return frame;
}

export const encode = (frame: ClientFrame | ServerFrame): string => JSON.stringify(frame);
export const decodeClientFrame = (text: string) => decode(clientFrames, text) as ClientFrame;
export const decodeServerFrame = (text: string) => decode(serverFrames, text) as ServerFrame;

/** WebSocket close codes with a meaning for the client. */
export const CLOSE = {
  invalidFrame: 4000,
  unsupportedVersion: 4001,
  unauthorized: 4002,
  sessionExpired: 4003,
  revoked: 4004,
} as const;
