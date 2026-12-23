#!/usr/bin/env node
// Renders every Kiteport PNG/ICO from its two SVG masters, docs/assets/brand/icon.svg and
// docs/assets/hero.svg. Rerun after editing either one and commit the results.
// Usage: node scripts/kiteport/export-brand-assets.mjs
// oxlint-disable t3code/namespace-node-imports -- standalone asset helper
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";

import { encodePngIco, WINDOWS_ICON_SIZES } from "../lib/icon-export.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (file) => fs.readFile(path.join(root, file), "utf8");
const write = (file, contents) => fs.writeFile(path.join(root, file), contents);

const hero = await read("docs/assets/hero.svg");
const icon = await read("docs/assets/brand/icon.svg");
// GitHub rounds avatars itself, so those are full bleed.
const squareIcon = icon.replace(' rx="232"', "");
if (squareIcon === icon) throw new Error("icon.svg no longer has the expected tile corner radius.");

const png = (svg, size) =>
  sharp(Buffer.from(svg), { density: Math.max(72, (72 * size) / 256) })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();

const webIcons = {
  "favicon-16x16.png": 16,
  "favicon-32x32.png": 32,
  "apple-touch-icon.png": 180,
  "icon-192x192.png": 192,
  "icon-512x512.png": 512,
};

await Promise.all([
  ...Object.entries(webIcons).map(async ([name, size]) =>
    write(`apps/web/public/${name}`, await png(icon, size)),
  ),
  Promise.all(
    WINDOWS_ICON_SIZES.map(async (size) => ({ size, contents: await png(icon, size) })),
  ).then((images) => write("apps/web/public/favicon.ico", encodePngIco(images))),
  ...[512, 1024].map(async (size) =>
    write(`docs/assets/brand/avatar-${size}.png`, await png(squareIcon, size)),
  ),
  // The hero's rounded corners are filled with its own night colour for link cards.
  sharp(Buffer.from(hero))
    .flatten({ background: "#081d30" })
    .png({ compressionLevel: 9 })
    .toBuffer()
    .then((contents) => write("docs/assets/brand/social-preview.png", contents)),
]);
