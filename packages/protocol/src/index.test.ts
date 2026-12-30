import { describe, expect, test } from "vitest";
import {
  type ClientFrame,
  decodeClientFrame,
  decodeServerFrame,
  encode,
  isSupportedVersion,
  PROTOCOL_VERSION,
  ProtocolError,
  type ServerFrame,
} from "./index.ts";

const hello: ClientFrame = {
  type: "hello",
  clientId: "c1",
  protocolVersion: 1,
  appVersion: "abc",
  cursor: 0,
  pending: 2,
};
const command: ClientFrame = {
  type: "command",
  id: "01",
  name: "add",
  args: null,
  clientTime: 1,
};

const client: ClientFrame[] = [
  hello,
  { ...hello, ticket: "t" },
  { ...hello, parts: true },
  command,
  { ...command, args: { list: [1, "a", false] }, expectedVersion: 7 },
  { type: "auth", ticket: "t" },
  { type: "ping" },
  { type: "pong" },
];

const server: ServerFrame[] = [
  { type: "welcome", mode: "resume" },
  { type: "welcome", mode: "snapshot" },
  { type: "ack", id: "01", status: "applied", seq: 3 },
  { type: "ack", id: "01", status: "rejected", reason: "not allowed" },
  {
    type: "patch",
    seq: 3,
    changes: [
      { op: "put", key: "a", value: 0 },
      { op: "del", key: "b" },
    ],
  },
  { type: "snapshot", seq: 3, entries: [{ key: "a", value: { n: 1 } }] },
  { type: "snapshot", seq: 3, entries: [], more: true },
  { type: "appUpdate", appVersion: "def" },
  { type: "reauth", expiresAt: 100 },
  { type: "ping" },
  { type: "pong" },
];

test.each(client)("client $type survives a round trip", (frame) => {
  expect(decodeClientFrame(encode(frame))).toEqual(frame);
});

test.each(server)("server $type survives a round trip", (frame) => {
  expect(decodeServerFrame(encode(frame))).toEqual(frame);
});

describe("rejects", () => {
  test.each([
    "{",
    "null",
    "1",
    "[]",
    "{}",
    '{"type":1}',
    '{"type":"nope"}',
    '{"type":"toString"}',
    '{"type":"patch","seq":1,"changes":[]}',
    JSON.stringify({ ...hello, clientId: "" }),
    JSON.stringify({ ...hello, cursor: -1 }),
    JSON.stringify({ ...hello, cursor: 1.5 }),
    JSON.stringify({ ...hello, ticket: 1 }),
    JSON.stringify({ ...hello, parts: 1 }),
    JSON.stringify({ ...command, args: undefined }),
    JSON.stringify({ ...command, expectedVersion: "7" }),
  ])("client frame %s", (text) => {
    expect(() => decodeClientFrame(text)).toThrow(ProtocolError);
  });

  test.each([
    '{"type":"hello"}',
    '{"type":"welcome","mode":"other"}',
    '{"type":"ack","id":"1","status":"applied"}',
    '{"type":"ack","id":"1","status":"rejected"}',
    '{"type":"ack","id":"1","status":"other","reason":"x","seq":1}',
    '{"type":"patch","seq":1,"changes":{}}',
    '{"type":"patch","seq":1,"changes":[null]}',
    '{"type":"patch","seq":1,"changes":[{"op":"put","key":"a"}]}',
    '{"type":"patch","seq":1,"changes":[{"op":"move","key":"a"}]}',
    '{"type":"snapshot","seq":1,"entries":[{"value":1}]}',
    '{"type":"snapshot","seq":1,"entries":[],"more":1}',
  ])("server frame %s", (text) => {
    expect(() => decodeServerFrame(text)).toThrow(ProtocolError);
  });
});

test("accepts only the current and previous protocol versions", () => {
  expect(isSupportedVersion(PROTOCOL_VERSION)).toBe(true);
  expect(isSupportedVersion(PROTOCOL_VERSION + 1)).toBe(false);
  expect(isSupportedVersion(PROTOCOL_VERSION - 2)).toBe(false);
  expect(isSupportedVersion(0)).toBe(false);
});
