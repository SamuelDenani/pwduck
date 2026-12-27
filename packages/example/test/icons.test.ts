import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const file = (path: string) => readFileSync(new URL(`../public${path}`, import.meta.url));
/** Width and height from the PNG header. */
const sizeOf = (path: string) => `${file(path).readUInt32BE(16)}x${file(path).readUInt32BE(20)}`;

test("the manifest and the page point at icons of the declared size", () => {
  const manifest = JSON.parse(file("/manifest.webmanifest").toString()) as {
    icons: { src: string; sizes: string; purpose?: string }[];
  };
  for (const { src, sizes } of manifest.icons) expect(sizeOf(src)).toBe(sizes);
  expect(manifest.icons.map((icon) => icon.sizes)).toEqual(
    expect.arrayContaining(["192x192", "512x512"]),
  );
  expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);

  const touch = /rel="apple-touch-icon" href="([^"]+)"/.exec(file("/index.html").toString());
  expect(sizeOf(touch?.[1] as string)).toBe("180x180");
  // Colour type 2 is RGB with no alpha: iOS paints transparency black.
  expect(file(touch?.[1] as string)[25]).toBe(2);
});
