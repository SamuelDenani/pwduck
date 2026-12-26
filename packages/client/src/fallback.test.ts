import { expect, test, vi } from "vitest";
import { type Transport, withFallback } from "./index.ts";

function fake(connect: () => Promise<void>) {
  const link = {
    drop: (_: number) => {},
    message: (_: string) => {},
    connect,
    send: vi.fn(),
    close: vi.fn(),
    onMessage(listener: (data: string) => void) {
      link.message = listener;
    },
    onClose(listener: (code: number) => void) {
      link.drop = listener;
    },
  } satisfies Transport & Record<string, unknown>;
  return link;
}

test("uses the primary while it connects and reports only its real closes", async () => {
  const primary = fake(async () => {});
  const secondary = vi.fn();
  const transport = withFallback(() => primary, secondary)();
  const seen: unknown[] = [];
  transport.onMessage((data) => seen.push(data));
  transport.onClose((code) => seen.push(code));
  transport.send("before");
  await transport.connect();
  transport.send("x");
  primary.message("m");
  primary.drop(4004);
  transport.close();
  expect([seen, primary.send.mock.calls, secondary.mock.calls]).toEqual([["m", 4004], [["x"]], []]);
});

test("moves to the secondary when the primary hangs", async () => {
  const primary = fake(() => new Promise(() => {}));
  const secondary = fake(async () => {});
  const transport = withFallback(
    () => primary,
    () => secondary,
    5,
  )();
  const codes: number[] = [];
  transport.onClose((code) => codes.push(code));
  await transport.connect();
  primary.drop(1006);
  secondary.drop(1000);
  expect(primary.close).toHaveBeenCalled();
  expect(codes).toEqual([1000]);
});

test("does not start the secondary after being closed", async () => {
  let fail = () => {};
  const primary = fake(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new Error("no"));
      }),
  );
  const secondary = vi.fn();
  const transport = withFallback(() => primary, secondary)();
  const connecting = transport.connect();
  transport.close();
  fail();
  await expect(connecting).rejects.toThrow("no");
  expect(secondary).not.toHaveBeenCalled();
});
