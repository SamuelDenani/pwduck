import { type SyncOptions, type SyncStatus, startSync } from "./sync.ts";

type Message =
  | { type: "status"; status: SyncStatus; code?: number }
  | { type: "appUpdate"; appVersion: string }
  | { type: "ask" };

/**
 * One connection for all tabs. The tab holding the Web Lock runs the sync loop. The others only
 * use the store, and hear status and app updates from the owner.
 */
export function startSharedSync(options: SyncOptions) {
  const name = `pwduck-sync:${options.store.name}`;
  const channel = new BroadcastChannel(name);
  const abort = new AbortController();
  let sync: ReturnType<typeof startSync> | undefined;
  let status: { status: SyncStatus; code?: number } | undefined;
  let release = () => {};

  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === "ask") {
      if (sync && status) channel.postMessage({ type: "status", ...status });
    } else if (sync) return;
    else if (data.type === "status") options.onStatus?.(data.status, data.code);
    else options.onAppUpdate?.(data.appVersion);
  };

  navigator.locks
    .request(name, { signal: abort.signal }, () => {
      if (abort.signal.aborted) return;
      sync = startSync({
        ...options,
        onStatus(next, code) {
          status = { status: next, ...(code === undefined ? {} : { code }) };
          channel.postMessage({ type: "status", ...status });
          options.onStatus?.(next, code);
        },
        onAppUpdate(appVersion) {
          channel.postMessage({ type: "appUpdate", appVersion });
          options.onAppUpdate?.(appVersion);
        },
      });
      // Held until this tab stops or closes.
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    })
    .catch((error) => {
      if (!abort.signal.aborted) options.onError?.(error);
    });
  channel.postMessage({ type: "ask" });

  function stop() {
    unwatch();
    abort.abort();
    sync?.stop();
    release();
    channel.close();
  }
  // Frees the lock, so a tab already on the new version can take the connection.
  const unwatch = options.store.onOutdated(stop);

  return { wake: () => sync?.wake(), stop };
}
