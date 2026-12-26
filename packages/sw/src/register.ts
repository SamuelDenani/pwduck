export type RegisterOptions = {
  script?: string;
  /**
   * A new version is downloaded. Call `reload` to switch now; otherwise it takes over once every
   * tab has been closed.
   */
  onUpdateReady?: (reload: () => void) => void;
};

/** Registers the service worker. Call `check` when the server sends `appUpdate`. */
export async function registerApp(options: RegisterOptions = {}) {
  const { serviceWorker } = navigator;
  const registration = await serviceWorker.register(options.script ?? "/sw.js");

  const offer = (worker: ServiceWorker) =>
    options.onUpdateReady?.(() => {
      serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
      worker.postMessage("skipWaiting");
    });
  const watch = (worker: ServiceWorker | null) => {
    worker?.addEventListener("statechange", () => {
      // With no controller this is the first install, not an update.
      if (worker.state === "installed" && serviceWorker.controller) offer(worker);
    });
  };

  if (registration.waiting && serviceWorker.controller) offer(registration.waiting);
  watch(registration.installing);
  registration.addEventListener("updatefound", () => watch(registration.installing));

  return { check: () => registration.update() };
}
