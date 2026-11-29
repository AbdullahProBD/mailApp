import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

/* eslint-disable security/detect-non-literal-fs-filename -- paths are discovered
   only by walking the trusted build directory at startup; symbols are skipped
   and every canonical path is checked to remain below its real root. */

export interface StaticAsset {
  body: Buffer;
  extension: string;
}

/**
 * Load regular files from generated Storybook output once at startup. Request
 * paths are only used as keys into this in-memory index and never reach fs.
 * Symbolic links and targets outside the output root are intentionally omitted.
 */
export async function indexStaticFiles(root: string): Promise<Map<string, StaticAsset>> {
  const absoluteRoot = await realpath(path.resolve(root));
  const files = new Map<string, StaticAsset>();

  async function visit(directory: string, relativeDirectory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;

      const relativePath = relativeDirectory
        ? path.posix.join(relativeDirectory, entry.name)
        : entry.name;
      const absolutePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        const canonicalDirectory = await realpath(absolutePath);
        if (
          canonicalDirectory !== absoluteRoot &&
          !canonicalDirectory.startsWith(`${absoluteRoot}${path.sep}`)
        ) {
          continue;
        }
        await visit(canonicalDirectory, relativePath);
      } else if (entry.isFile()) {
        const canonicalFile = await realpath(absolutePath);
        if (!canonicalFile.startsWith(`${absoluteRoot}${path.sep}`)) continue;
        const asset: StaticAsset = {
          body: await readFile(canonicalFile),
          extension: path.extname(relativePath),
        };
        files.set(`/${relativePath}`, asset);
        if (relativePath === "index.html") {
          files.set("/", asset);
        } else if (relativePath.endsWith("/index.html")) {
          const directoryRoute = `/${relativePath.slice(0, -"/index.html".length)}`;
          files.set(directoryRoute, asset);
          files.set(`${directoryRoute}/`, asset);
        }
      }
    }
  }

  await visit(absoluteRoot, "");
  return files;
}

/** Resolve a request URL to an already-loaded asset without filesystem access. */
export function resolveStaticRequest(
  requestTarget: string,
  files: ReadonlyMap<string, StaticAsset>,
): StaticAsset | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(requestTarget, "http://localhost").pathname);
  } catch {
    return null;
  }

  if (pathname.includes("\\") || pathname.includes("\0")) return null;
  if (pathname.split("/").some((segment) => segment === "..")) return null;

  const normalized = path.posix.normalize(`/${pathname.replace(/^\/+/, "")}`);
  const direct = files.get(normalized);
  if (direct) return direct;

  return files.get(`${normalized.replace(/\/$/u, "")}/index.html`) ?? null;
}
