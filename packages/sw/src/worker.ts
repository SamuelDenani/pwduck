// The service worker. It must stay free of imports: the build turns this file into sw.js by
// stripping the types and the export keywords.

export type Manifest = { version: string; files: Record<string, string> };

export type WorkerScope = {
  caches: CacheStorage;
  fetch: typeof fetch;
  location: { origin: string };
  skipWaiting(): Promise<void>;
  addEventListener(type: string, listener: (event: never) => void): void;
};

const PREFIX = "pwduck-";
const MANIFEST_KEY = "/__pwduck_manifest";

export async function digest(data: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function previousVersion(scope: WorkerScope, current: string) {
  for (const name of await scope.caches.keys()) {
    if (!name.startsWith(PREFIX) || name === current) continue;
    const cache = await scope.caches.open(name);
    const manifest = await cache.match(MANIFEST_KEY);
    // Only a complete cache has its manifest, which is written last.
    if (manifest) return { cache, files: ((await manifest.json()) as Manifest).files };
  }
}

/** Fills the cache of the new version, or leaves no trace of it. */
export async function install(scope: WorkerScope, manifest: Manifest) {
  const name = PREFIX + manifest.version;
  const cache = await scope.caches.open(name);
  const previous = await previousVersion(scope, name);
  try {
    await Promise.all(
      Object.entries(manifest.files).map(async ([path, hash]) => {
        if (previous?.files[path] === hash) {
          const kept = await previous.cache.match(path);
          if (kept) return cache.put(path, kept);
        }
        const response = await scope.fetch(path, { cache: "reload" });
        // The hash also catches a deploy that changes while we download.
        if (!response.ok || (await digest(await response.clone().arrayBuffer())) !== hash) {
          throw new Error(`could not download ${path}`);
        }
        await cache.put(path, response);
      }),
    );
    await cache.put(MANIFEST_KEY, new Response(JSON.stringify(manifest)));
  } catch (error) {
    await scope.caches.delete(name);
    throw error;
  }
}

export async function activate(scope: WorkerScope, manifest: Manifest) {
  for (const name of await scope.caches.keys()) {
    if (name.startsWith(PREFIX) && name !== PREFIX + manifest.version) {
      await scope.caches.delete(name);
    }
  }
}

/** The cached path that answers a request, if any. Any navigation gets the app shell. */
export function cacheKey(
  scope: WorkerScope,
  manifest: Manifest,
  request: { method: string; url: string; mode: string },
) {
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== scope.location.origin) return;
  if (url.pathname.startsWith("/sync/")) return;
  if (Object.hasOwn(manifest.files, url.pathname)) return url.pathname;
  if (request.mode === "navigate" && Object.hasOwn(manifest.files, "/")) return "/";
}

export function start(scope: WorkerScope, manifest: Manifest) {
  scope.addEventListener("install", (event: { waitUntil(p: Promise<unknown>): void }) => {
    event.waitUntil(install(scope, manifest));
  });
  scope.addEventListener("activate", (event: { waitUntil(p: Promise<unknown>): void }) => {
    event.waitUntil(activate(scope, manifest));
  });
  scope.addEventListener("message", (event: { data: unknown }) => {
    if (event.data === "skipWaiting") scope.skipWaiting();
  });
  scope.addEventListener(
    "fetch",
    (event: { request: Request; respondWith(r: Promise<Response>): void }) => {
      const key = cacheKey(scope, manifest, event.request);
      if (key === undefined) return;
      event.respondWith(
        scope.caches
          .open(PREFIX + manifest.version)
          .then((cache) => cache.match(key))
          .then((cached) => cached ?? scope.fetch(event.request)),
      );
    },
  );
}
