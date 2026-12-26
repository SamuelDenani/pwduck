import { afterEach, expect, test, vi } from "vitest";
import { registerApp } from "./register.ts";

afterEach(() => vi.unstubAllGlobals());

const worker = () =>
  Object.assign(new EventTarget(), { state: "installing", postMessage: vi.fn() });

function setup(controller: object | null) {
  const registration = Object.assign(new EventTarget(), {
    waiting: null as ReturnType<typeof worker> | null,
    installing: null as ReturnType<typeof worker> | null,
    update: vi.fn(),
  });
  const serviceWorker = Object.assign(new EventTarget(), {
    controller,
    register: vi.fn(async () => registration),
  });
  const reload = vi.fn();
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("location", { reload });
  return { registration, serviceWorker, reload };
}

const installed = (next: ReturnType<typeof worker>) => {
  next.state = "installed";
  next.dispatchEvent(new Event("statechange"));
};

test("offers an update and reloads once the new worker takes over", async () => {
  const { registration, serviceWorker, reload } = setup({});
  const onUpdateReady = vi.fn((apply: () => void) => apply());
  const app = await registerApp({ onUpdateReady });
  expect(serviceWorker.register).toHaveBeenCalledWith("/sw.js");

  const next = worker();
  registration.installing = next;
  registration.dispatchEvent(new Event("updatefound"));
  installed(next);
  expect(next.postMessage).toHaveBeenCalledWith("skipWaiting");
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  expect(reload).toHaveBeenCalledOnce();
  await app.check();
  expect(registration.update).toHaveBeenCalled();
});

test("offers a worker already waiting, and stays quiet on the first install", async () => {
  const waiting = setup({});
  waiting.registration.waiting = worker();
  const onUpdateReady = vi.fn();
  await registerApp({ script: "/x.js", onUpdateReady });
  expect(onUpdateReady).toHaveBeenCalledOnce();

  const first = setup(null);
  first.registration.installing = worker();
  onUpdateReady.mockClear();
  await registerApp({ onUpdateReady });
  installed(first.registration.installing);
  expect(onUpdateReady).not.toHaveBeenCalled();
});
