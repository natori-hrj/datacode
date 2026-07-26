import path from "node:path";
import fs from "node:fs/promises";

/**
 * The boundary that file paths must stay inside.
 *
 * Paths reaching the tools are model output, which is untrusted input. Every
 * one of them goes through here first.
 */
export class Workspace {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /**
   * Resolve a path and confirm it lands inside the workspace.
   *
   * Resolves symlinks too, otherwise a link inside the workspace is an easy
   * way out of it.
   */
  async resolve(input: string): Promise<string> {
    const candidate = path.resolve(this.root, input);
    const real = await realpathOrParent(candidate);
    const realRoot = await fs.realpath(this.root);

    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new Error(`Path is outside the workspace: ${input}`);
    }
    return candidate;
  }

  relative(absolute: string): string {
    return path.relative(this.root, absolute) || ".";
  }
}

/**
 * Resolve the nearest existing ancestor, then re-append the missing segments.
 *
 * Lets a path that does not exist yet still be checked — needed for anything
 * that writes a new file.
 */
async function realpathOrParent(target: string): Promise<string> {
  let current = target;
  const segments: string[] = [];

  for (;;) {
    try {
      const real = await fs.realpath(current);
      return segments.length > 0 ? path.join(real, ...segments) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      segments.unshift(path.basename(current));
      current = parent;
    }
  }
}
