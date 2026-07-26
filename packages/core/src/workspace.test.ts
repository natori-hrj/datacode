import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Workspace } from "./workspace.ts";

let root: string;
let workspace: Workspace;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dc-ws-")));
  await fs.mkdir(path.join(root, "nested"));
  await fs.writeFile(path.join(root, "nested", "a.csv"), "x\n1\n");
  workspace = new Workspace(root);
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("Workspace.resolve", () => {
  it("resolves a relative path inside the workspace", async () => {
    // Arrange
    const input = "nested/a.csv";

    // Act
    const resolved = await workspace.resolve(input);

    // Assert
    expect(resolved).toBe(path.join(root, "nested", "a.csv"));
  });

  it("resolves a path that does not exist yet", async () => {
    const resolved = await workspace.resolve("nested/new/output.csv");
    expect(resolved).toBe(path.join(root, "nested", "new", "output.csv"));
  });

  it.each([
    ["parent traversal", "../escape.csv"],
    ["deep parent traversal", "../../../etc/hosts"],
    ["absolute path", "/etc/hosts"],
    ["traversal through a subdirectory", "nested/../../escape.csv"],
  ])("rejects %s", async (_label, input) => {
    await expect(workspace.resolve(input)).rejects.toThrow(
      /outside the workspace/,
    );
  });

  it("rejects an escape through a symlink", async () => {
    // Arrange: a link inside the workspace pointing out of it
    const outside = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "dc-outside-")),
    );
    await fs.writeFile(path.join(outside, "secret.csv"), "s\n1\n");
    await fs.symlink(outside, path.join(root, "link"));

    // Act / Assert
    await expect(workspace.resolve("link/secret.csv")).rejects.toThrow(
      /outside the workspace/,
    );

    await fs.rm(path.join(root, "link"));
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("rejects a sibling directory whose name shares the workspace prefix", async () => {
    // With a root of /tmp/dc-ws-abc, /tmp/dc-ws-abc-evil must not pass.
    const sibling = `${root}-evil`;
    await fs.mkdir(sibling, { recursive: true });

    await expect(workspace.resolve(sibling)).rejects.toThrow(
      /outside the workspace/,
    );

    await fs.rm(sibling, { recursive: true, force: true });
  });
});
