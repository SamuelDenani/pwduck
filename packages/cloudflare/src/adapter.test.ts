// The Workers runtime tests are in miniflare.test.ts. This runs the same code in Node for the
// failure paths that cannot be provoked from outside the runtime.
import { DatabaseSync } from "node:sqlite";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { CLOSE } from "@pwduck/protocol";
import { afterEach, expect, test, vi } from "vitest";
import { pwduckScope } from "./index.ts";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  vi.stubGlobal("WebSocketRequestResponsePair", class {});
  const db = new DatabaseSync(":memory:");
  const sockets: ReturnType<typeof socket>[] = [];
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: () => sockets,
    storage: {
      sql: {
        exec: (sql: string, ...params: string[]) => ({
          toArray: () => db.prepare(sql).all(...params),
        }),
      },
      transactionSync: <T>(work: () => T) => work(),
    },
  };
  const onError = vi.fn();
  const Scope = pwduckScope({
    auth: "none",
    scopes: ["gate"],
    mutators: {},
    appVersion: "v2",
    onError,
  });
  const object = new Scope(ctx as unknown as DurableObjectState);
  return { db, object, sockets, onError };
}

function socket() {
  let attachment: unknown = null;
  return {
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment(value: unknown) {
      attachment = value;
    },
  };
}

const hello = JSON.stringify({
  type: "hello",
  clientId: "c",
  protocolVersion: 1,
  appVersion: "v1",
  cursor: 0,
  pending: 0,
});

test("refuses binary and oversized frames", () => {
  const { object } = setup();
  const link = socket();
  object.webSocketMessage(link as never, new ArrayBuffer(1));
  object.webSocketMessage(link as never, "x".repeat(1024 * 1024 + 1));
  expect(link.close.mock.calls).toEqual([[CLOSE.invalidFrame], [1009]]);
});

test("closes with an error when storage fails", () => {
  const { db, object, onError } = setup();
  const link = socket();
  object.webSocketMessage(link as never, hello);
  db.exec("DROP TABLE processed_commands");
  const command = { type: "command", id: "1", name: "x", args: null, clientTime: 0 };
  object.webSocketMessage(link as never, JSON.stringify(command));
  expect(link.close).toHaveBeenCalledWith(1011);
  expect(onError).toHaveBeenCalled();
});

test("tolerates sockets that are already closing", () => {
  const { object } = setup();
  const link = socket();
  const gone = () => {
    throw new Error("closed");
  };
  link.send.mockImplementation(gone);
  object.webSocketMessage(link as never, hello);
  link.close.mockImplementation(gone);
  expect(() => object.webSocketClose(link as never)).not.toThrow();
});
