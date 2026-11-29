/**
 * Static server for the Storybook visual-regression suite.
 *
 * The suite runs against `storybook-static`, not the dev server: no HMR, no
 * websocket, no rebuild during a run. The server binds to loopback only, sets
 * `no-store` so Chromium never reuses a stale asset between stories. At startup
 * it indexes regular files below the static root; requests only look up that
 * fixed index and never reach the filesystem with a user-controlled path.
 */
import { createServer } from "node:http";
import path from "node:path";

import { indexStaticFiles, resolveStaticRequest } from "./storybook-static-files";

const port = Number(process.env.STORYBOOK_PORT ?? 3200);
const root = path.resolve(process.cwd(), "storybook-static");

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const files = await indexStaticFiles(root);
const fallback = files.get("/iframe.html");

const server = createServer((request, response) => {
  const asset = resolveStaticRequest(request.url ?? "/", files) ?? fallback;
  if (!asset) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, {
    "content-type": MIME[asset.extension] ?? "application/octet-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(asset.body);
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`Storybook static server listening on http://127.0.0.1:${String(port)}\n`);
});
