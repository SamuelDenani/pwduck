import { afterEach, expect, test, vi } from "vitest";
import { type Connection, createSseHub } from "./index.ts";

afterEach(() => vi.useRealTimers());

async function read(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const { value, done } = await reader.read();
  return done ? null : new TextDecoder().decode(value);
}

test("keeps a quiet stream alive and ends an idle one", async () => {
  vi.useFakeTimers();
  const receive = vi.fn((connection: Connection, data: string) => connection.send(data));
  const hub = createSseHub({ receive, keepaliveMs: 10, idleMs: 25 });
  const reader = (hub.open().body as ReadableStream<Uint8Array>).getReader();
  const id = /data: (.+)/.exec((await read(reader)) as string)?.[1] as string;

  await vi.advanceTimersByTimeAsync(10);
  expect(await read(reader)).toBe(":\n\n");
  expect(hub.post(id, '{"a":1}')).toBe(204);
  expect(await read(reader)).toBe('data: {"a":1}\n\n');

  await vi.advanceTimersByTimeAsync(25);
  expect(hub.connections()).toEqual([]);
  expect(hub.post(id, "late")).toBe(410);
});

test("closes with a code, and tolerates use after the end", async () => {
  const hub = createSseHub({ receive: () => {} });
  const reader = (hub.open().body as ReadableStream<Uint8Array>).getReader();
  await read(reader);
  const [connection] = hub.connections() as [Connection];
  connection.close(4001);
  connection.send("ignored");
  expect(await read(reader)).toBe("event: close\ndata: 4001\n\n");
  expect(await read(reader)).toBeNull();

  const cancelled = hub.open().body as ReadableStream<Uint8Array>;
  await cancelled.cancel();
  expect(hub.connections()).toEqual([]);
  hub.open();
  hub.close();
  expect(hub.connections()).toEqual([]);
});
