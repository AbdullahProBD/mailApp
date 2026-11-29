import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { indexStaticFiles, resolveStaticRequest } from "../../scripts/storybook-static-files";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function createBuild(): Promise<{ root: string; outside: string }> {
  const parent = await mkdtemp(path.join(os.tmpdir(), "storybook-static-test-"));
  temporaryDirectories.push(parent);
  const root = path.join(parent, "storybook-static");
  const outside = path.join(parent, "secret.txt");
  await mkdir(path.join(root, "assets"), { recursive: true });
  await mkdir(path.join(root, "nested"), { recursive: true });
  await writeFile(path.join(root, "iframe.html"), "iframe");
  await writeFile(path.join(root, "assets", "app.js"), "bundle");
  await writeFile(path.join(root, "nested", "index.html"), "nested");
  await writeFile(outside, "secret");
  return { root, outside };
}

describe("Storybook static file index", () => {
  it("indexes files and directory index routes under the build root", async () => {
    const { root } = await createBuild();
    const files = await indexStaticFiles(root);

    expect(resolveStaticRequest("/assets/app.js?v=1", files)?.body.toString()).toBe("bundle");
    expect(resolveStaticRequest("/assets/app.js", files)?.extension).toBe(".js");
    expect(resolveStaticRequest("/nested/", files)?.body.toString()).toBe("nested");
    expect(resolveStaticRequest("/missing", files)).toBeNull();
  });

  it("rejects traversal and malformed encoded paths", async () => {
    const { root } = await createBuild();
    const files = await indexStaticFiles(root);

    expect(resolveStaticRequest("/%2e%2e/secret.txt", files)).toBeNull();
    expect(resolveStaticRequest("/..%2fsecret.txt", files)).toBeNull();
    expect(resolveStaticRequest("/%E0%A4%A", files)).toBeNull();
    expect(resolveStaticRequest("/%5c..%5csecret.txt", files)).toBeNull();
  });

  it("does not index symbolic links", async () => {
    const { root, outside } = await createBuild();
    await symlink(outside, path.join(root, "leaked.txt"));
    const files = await indexStaticFiles(root);

    expect(resolveStaticRequest("/leaked.txt", files)).toBeNull();
  });
});
