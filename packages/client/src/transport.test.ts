import { afterEach, expect, test, vi } from "vitest";
import { httpTicket, WebSocketTransport } from "./index.ts";

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket;
  readyState = 0;
  sent: string[] = [];
  onopen = () => {};
  onmessage = (_: { data: unknown }) => {};
  onclose = (_: { code: number }) => {};
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.onclose({ code: 1000 });
  }
}

afterEach(() => vi.unstubAllGlobals());

test("sends only when open and passes text frames and the close code", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const transport = new WebSocketTransport("wss://example.test");
  const messages: string[] = [];
  const codes: number[] = [];
  transport.onMessage((data) => messages.push(data));
  transport.onClose((code) => codes.push(code));
  transport.send("before");

  const connected = transport.connect();
  transport.send("connecting");
  const socket = FakeSocket.last;
  socket.readyState = 1;
  socket.onopen();
  await connected;
  transport.send("open");
  socket.onmessage({ data: "hi" });
  socket.onmessage({ data: new ArrayBuffer(1) });
  transport.close();

  expect(socket.url).toBe("wss://example.test");
  expect(socket.sent).toEqual(["open"]);
  expect(messages).toEqual(["hi"]);
  expect(codes).toEqual([1000]);
});

test("rejects when the socket closes before opening", async () => {
  vi.stubGlobal("WebSocket", FakeSocket);
  const transport = new WebSocketTransport("wss://example.test");
  const connected = transport.connect();
  transport.close();
  await expect(connected).rejects.toThrow("1000");
});

test("asks for a ticket over authenticated HTTP", async () => {
  const fetch = vi.fn(async () => Response.json({ ticket: "t1" }));
  vi.stubGlobal("fetch", fetch);
  await expect(httpTicket("https://x/sync/a")()).resolves.toBe("t1");
  await httpTicket("https://x/sync/a", () => ({ authorization: "a" }))();
  expect(fetch).toHaveBeenLastCalledWith("https://x/sync/a/ticket", {
    method: "POST",
    credentials: "include",
    headers: { authorization: "a" },
  });
  fetch.mockResolvedValue(new Response(null, { status: 401 }));
  await expect(httpTicket("https://x/sync/a")()).rejects.toThrow("401");
});
