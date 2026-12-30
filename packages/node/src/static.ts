import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** Serves the built app. Always revalidated: the service worker does the caching. */
export async function serveFile(root: string, request: Request) {
  if (request.method !== "GET") return new Response(null, { status: 404 });
  try {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const base = resolve(root);
    const file = resolve(base, `.${path.endsWith("/") ? `${path}index.html` : path}`);
    if (!file.startsWith(base + sep)) return new Response(null, { status: 404 });
    return new Response(await readFile(file), {
      headers: {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
