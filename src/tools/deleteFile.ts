import { promises as fs } from "node:fs";
import path from "node:path";
import type { Tool, ToolContext } from "../types.js";
import { isProtectedPath, isUserConfigPath } from "../protected.js";
import { resolveWithinWorkspace } from "../workspacePath.js";

interface Input {
  path: string;
  /** Required (and must be explicitly true) to delete a directory and everything inside it — mirrors `rm` vs `rm -rf`: deleting a whole tree is a much bigger, harder-to-undo action than deleting one file, so it's never implied by omission. */
  recursive?: boolean;
}

const MAX_ENTRIES_CHECKED = 50_000;

/**
 * The first protected file or folder (.env, a key, .git) inside a folder, as a path relative to the workspace, or
 * "too many" when the folder holds too many entries to check. Links are not followed. A recursive delete would
 * otherwise remove files that delete_file refuses to delete one by one.
 */
async function findProtectedInside(dir: string, workspaceAbs: string): Promise<string | null> {
  let seen = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES_CHECKED) return "too many";
      const abs = path.join(current, entry.name);
      const rel = path.relative(workspaceAbs, abs).split(path.sep).join("/");
      if (isProtectedPath(entry.isDirectory() ? `${rel}/` : rel)) return rel;
      if (entry.isDirectory()) stack.push(abs);
    }
  }
  return null;
}

export const deleteFileTool: Tool<Input, { path: string; deletedDirectory: boolean }> = {
  name: "delete_file",
  description:
    "Delete a file (or, with recursive: true, a whole directory) relative to the workspace root. Refuses to delete a directory unless recursive is explicitly true.",
  permission: "WRITE",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      recursive: { type: "boolean", description: "Required to delete a directory and its contents; ignored for a plain file." },
    },
    required: ["path"],
  },
  async execute(input, ctx: ToolContext) {
    if (isProtectedPath(input.path)) {
      return { ok: false, output: null, error: `Refusing to delete protected path: ${input.path}` };
    }
    const resolved = await resolveWithinWorkspace(ctx.workspaceRoot, input.path);
    if (!resolved.ok) {
      return { ok: false, output: null, error: resolved.error };
    }
    const abs = resolved.abs;
    if (await isUserConfigPath(abs, { orContains: true })) {
      return { ok: false, output: null, error: `Refusing to delete ${input.path}: it is, or it contains, your localagent config folder, which the agent must not change.` };
    }
    // Same symlink-escape defense as edit_file/read_file (final review
    // Important #4): isProtectedPath above only ever saw the REQUESTED
    // string, never where a symlink actually resolves to — re-check
    // against the resolved, workspace-relative target too.
    const resolvedRoot = await resolveWithinWorkspace(ctx.workspaceRoot, ".");
    if (resolvedRoot.ok) {
      const resolvedRel = path.relative(resolvedRoot.abs, abs).split(path.sep).join("/");
      if (isProtectedPath(resolvedRel)) {
        return { ok: false, output: null, error: `Refusing to delete protected path: ${input.path}` };
      }
    }

    let stat;
    try {
      stat = await fs.lstat(abs);
    } catch (err: any) {
      return { ok: false, output: null, error: `Could not delete ${input.path}: ${err.message}` };
    }

    const isDirectory = stat.isDirectory();
    if (isDirectory && !input.recursive) {
      return {
        ok: false,
        output: null,
        error: `${input.path} is a directory — pass recursive: true to delete it and everything inside it, or name a specific file instead.`,
      };
    }

    if (isDirectory) {
      if (resolvedRoot.ok && abs === resolvedRoot.abs) {
        return { ok: false, output: null, error: "Refusing to delete the workspace folder itself. Delete the files or folders inside it that the task names." };
      }
      const inside = await findProtectedInside(abs, resolvedRoot.ok ? resolvedRoot.abs : abs);
      if (inside === "too many") {
        return { ok: false, output: null, error: `${input.path} holds too many files to check for protected ones (.env, keys, .git), so it was not deleted. Delete smaller folders.` };
      }
      if (inside !== null) {
        return { ok: false, output: null, error: `Refusing to delete ${input.path}: it contains the protected path ${inside}, which delete_file never deletes.` };
      }
    }

    try {
      await fs.rm(abs, { recursive: isDirectory, force: false });
    } catch (err: any) {
      return { ok: false, output: null, error: `Could not delete ${input.path}: ${err.message}` };
    }
    ctx.log(`Deleted ${input.path}`);
    return { ok: true, output: { path: input.path, deletedDirectory: isDirectory } };
  },
};
