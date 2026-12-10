import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProtectedPath } from "./protected.js";
import { isWithin } from "./workspacePath.js";
import type { Tool, ToolContext } from "./types.js";

/** The most extra folders one workspace can have. */
export const MAX_EXTRA_FOLDERS = 8;

/**
 * Extra folders: folders outside the workspace that the person chose, so the agent can READ them.
 * Reads only. Every write, delete and command stays in the workspace.
 * The list is kept in the app's own data folder, never in the project, so a cloned repository cannot give itself access.
 */

export type FolderCheck = { ok: true; abs: string } | { ok: false; error: string };

/** Checks a folder before it is added. Returns its real path. */
export async function checkExtraFolder(input: string, workspaceRoot: string, home: string = os.homedir()): Promise<FolderCheck> {
  const raw = input.trim().replace(/^["']|["']$/g, "");
  if (!raw) return { ok: false, error: "Give the path of a folder." };
  const expanded = raw === "~" || raw.startsWith("~/") ? path.join(home, raw.slice(1)) : raw;
  if (!path.isAbsolute(expanded)) return { ok: false, error: "Give a full path, for example /Users/me/notes." };
  let real: string;
  try {
    real = await fs.realpath(expanded);
    if (!(await fs.stat(real)).isDirectory()) return { ok: false, error: "That path is not a folder." };
  } catch {
    return { ok: false, error: "That folder does not exist." };
  }
  const realHome = await fs.realpath(home).catch(() => path.resolve(home));
  if (real === path.parse(real).root) return { ok: false, error: "The top of a drive is too wide. Choose a smaller folder." };
  // The home folder, and any folder that holds it, holds files with secrets that no rule can name.
  if (isWithin(realHome, real)) return { ok: false, error: "Your home folder (or a folder that holds it) is too wide. Choose a folder inside it." };
  // The folder itself, or any folder above it inside home, must not be a protected path such as .ssh.
  const underHome = isWithin(real, realHome) ? path.relative(realHome, real).split(path.sep).join("/") : real.split(path.sep).join("/");
  if (isProtectedPath(underHome) || isProtectedPath(`${underHome}/`)) return { ok: false, error: "That is a protected folder (it can hold keys or secrets)." };
  const realWorkspace = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
  if (isWithin(real, realWorkspace)) return { ok: false, error: "That folder is already inside the workspace." };
  return { ok: true, abs: real };
}

type Store = { workspaces: Record<string, string[]> };

async function keyFor(workspaceRoot: string): Promise<string> {
  return fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
}

async function readStore(file: string): Promise<Store> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    const workspaces: Record<string, string[]> = {};
    if (parsed && typeof parsed.workspaces === "object" && parsed.workspaces) {
      for (const [k, v] of Object.entries(parsed.workspaces)) if (Array.isArray(v)) workspaces[k] = v.filter((x): x is string => typeof x === "string" && path.isAbsolute(x));
    }
    return { workspaces };
  } catch {
    return { workspaces: {} };
  }
}

async function writeStore(file: string, store: Store): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function listExtraFolders(file: string, workspaceRoot: string): Promise<string[]> {
  return (await readStore(file)).workspaces[await keyFor(workspaceRoot)] ?? [];
}

/** Adds a checked folder. Returns an error text, or null when it was added. */
export async function addExtraFolder(file: string, workspaceRoot: string, input: string): Promise<{ ok: true; abs: string } | { ok: false; error: string }> {
  const checked = await checkExtraFolder(input, workspaceRoot);
  if (!checked.ok) return checked;
  const store = await readStore(file);
  const key = await keyFor(workspaceRoot);
  const current = store.workspaces[key] ?? [];
  if (current.includes(checked.abs)) return { ok: true, abs: checked.abs };
  if (current.length >= MAX_EXTRA_FOLDERS) return { ok: false, error: `A workspace can have up to ${MAX_EXTRA_FOLDERS} extra folders. Remove one first.` };
  store.workspaces[key] = [...current, checked.abs];
  await writeStore(file, store);
  return { ok: true, abs: checked.abs };
}

export async function removeExtraFolder(file: string, workspaceRoot: string, input: string): Promise<boolean> {
  const store = await readStore(file);
  const key = await keyFor(workspaceRoot);
  const current = store.workspaces[key] ?? [];
  const wanted = path.resolve(input.trim());
  const real = await fs.realpath(wanted).catch(() => wanted);
  const remaining = current.filter((f) => f !== real && f !== wanted);
  if (remaining.length === current.length) return false;
  if (remaining.length > 0) store.workspaces[key] = remaining;
  else delete store.workspaces[key];
  await writeStore(file, store);
  return true;
}

/**
 * Wraps a read tool so that a full path inside an extra folder is read as if that folder were the workspace.
 * The tool's own checks (protected paths, links that lead outside, secret redaction) then apply to that folder in the same way.
 * A path in the workspace, or a relative path, is passed on unchanged. A path outside the workspace and every extra folder gets the tool's normal refusal.
 */
export function withExtraFolders(tool: Tool, getFolders: () => string[]): Tool {
  const wrapped: Tool = {
    ...tool,
    async execute(input: any, ctx: ToolContext) {
      const raw = typeof input?.path === "string" ? input.path : null;
      if (raw === null || !path.isAbsolute(raw)) return tool.execute(input, ctx);
      const typed = path.resolve(raw);
      if (isWithin(typed, path.resolve(ctx.workspaceRoot))) return tool.execute(input, ctx);
      // The stored folders are real paths, so the requested path is compared by its real path too.
      // Without this a folder reached through a link (such as /tmp on a Mac) never matched.
      // A link inside the folder that leads out of it resolves to a path outside it, so it does not match either.
      const target = await fs.realpath(typed).catch(() => typed);
      const folder = getFolders().find((f) => isWithin(target, f));
      if (!folder) return tool.execute(input, ctx);
      const scoped = await tool.execute({ ...input, path: path.relative(folder, target) || "." }, { ...ctx, workspaceRoot: folder });
      // Paths in the result are relative to the extra folder, so say which one.
      if (scoped.ok && scoped.output && typeof scoped.output === "object" && !Array.isArray(scoped.output)) {
        return { ...scoped, output: { ...(scoped.output as object), relativeTo: folder } };
      }
      return scoped;
    },
  };
  // The model needs to know which folders it may read, so the list is part of the tool's description.
  Object.defineProperty(wrapped, "description", {
    enumerable: true,
    get: () => {
      const folders = getFolders();
      return folders.length === 0 ? tool.description : `${tool.description} Read only: full paths inside these extra folders also work: ${folders.join(", ")}.`;
    },
  });
  return wrapped;
}

export const FOLDERS_USAGE = [
  "Extra folders let the agent READ (not change) folders outside the workspace.",
  "Type /folders to list them, /folders add <full path> to add one, and /folders remove <full path> to remove one.",
  "Writes, deletes and commands stay inside the workspace. Protected files (keys, .env) stay hidden in every folder.",
].join("\n");

/** The /folders command. `workspaceRoot` null means no workspace was chosen. */
export async function foldersCommand(args: string, workspaceRoot: string | null, file: string | undefined): Promise<string> {
  if (!file) return "Extra folders are not available here.";
  if (!workspaceRoot) return "Choose a workspace folder first. Extra folders belong to a workspace.";
  const m = /^(add|remove)\s+([\s\S]+)$/i.exec(args.trim());
  if (!m) {
    if (args.trim()) return FOLDERS_USAGE;
    const list = await listExtraFolders(file, workspaceRoot);
    return list.length === 0 ? `No extra folders.\n\n${FOLDERS_USAGE}` : `Extra folders (read only):\n${list.map((f) => `- ${f}`).join("\n")}\n\n${FOLDERS_USAGE}`;
  }
  if (m[1]!.toLowerCase() === "add") {
    const r = await addExtraFolder(file, workspaceRoot, m[2]!);
    return r.ok ? `Added ${r.abs}. The agent can now read it. It cannot change it.` : `Not added: ${r.error}`;
  }
  return (await removeExtraFolder(file, workspaceRoot, m[2]!)) ? "Removed." : "That folder is not in the list.";
}
