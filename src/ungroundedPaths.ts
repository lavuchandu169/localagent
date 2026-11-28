import { promises as fs } from "node:fs";
import path from "node:path";

const MAX_REPORTED = 5;

// A path with a folder and a file extension, such as src/payments/retry.js. It
// must start the text or follow a space, a quote, a bracket or a backtick, so the
// tail of a web address (example.com/a/b.js) is not read as a project path.
const PATH_RE = /(?:^|[\s`'"(\[])((?:\.{1,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,6})(?=[\s`'")\],.:;!?]|$)/g;

/** The file paths a reply names (a folder, a file name and an extension), each once, in order. */
export function pathsNamedIn(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(PATH_RE)) {
    const candidate = match[1]!;
    if (!found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/**
 * The paths in a reply that do not exist in the workspace. A model that has
 * not looked at the project often invents plausible ones ("src/retry/retry.ts").
 * A path named in `knownText` is not counted: the user's own message (it may be
 * a file the user wants made) and the model's own tool calls (it may have just
 * deleted the file or looked for it).
 */
export async function missingPathsNamedIn(reply: string, knownText: string, workspaceRoot: string): Promise<string[]> {
  const root = path.resolve(workspaceRoot);
  const missing: string[] = [];
  for (const rel of pathsNamedIn(reply)) {
    if (knownText.includes(rel)) continue;
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + path.sep)) continue; // outside the workspace: not ours to judge
    try {
      await fs.access(abs);
    } catch {
      missing.push(rel);
      if (missing.length >= MAX_REPORTED) break;
    }
  }
  return missing;
}

/** The paths a reply names that do exist in the workspace. */
export async function existingPathsNamedIn(reply: string, workspaceRoot: string): Promise<string[]> {
  const root = path.resolve(workspaceRoot);
  const existing: string[] = [];
  for (const rel of pathsNamedIn(reply)) {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) continue;
    try {
      const stat = await fs.stat(abs);
      if (stat.isFile()) existing.push(path.relative(root, abs).split(path.sep).join("/"));
    } catch {
      /* not there */
    }
  }
  return existing;
}

/** The note for a reply that shows code from a project file the model never read. */
export function unreadFileNudge(unread: string[]): string {
  return (
    `Your answer describes or shows code from ${unread.join(", ")}, but you have not read ${unread.length === 1 ? "it" : "them"}. ` +
    "Read the file with read_file first, then answer from the real code. Do not write code from memory."
  );
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "venv", ".venv", "target", "vendor"]);
const MAX_SCANNED = 4000;

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || files.length >= MAX_SCANNED) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.length >= MAX_SCANNED) return;
      if (SKIP_DIRS.has(e.name) || e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs, depth + 1);
      else files.push(path.relative(root, abs).split(path.sep).join("/"));
    }
  }
  await walk(root, 0);
  return files;
}

const stemOf = (p: string) => path.posix.basename(p).replace(/\.[^.]*$/, "").toLowerCase();

/**
 * For each invented path, the real file that most likely was meant: the same
 * file name apart from the extension (retry.ts for retry.js), preferring the
 * one that shares the most folders with the invented path.
 */
export async function closestRealPaths(missing: string[], workspaceRoot: string): Promise<Record<string, string>> {
  const files = await listFiles(path.resolve(workspaceRoot));
  const result: Record<string, string> = {};
  for (const invented of missing) {
    const stem = stemOf(invented);
    const inventedDirs = invented.split("/").slice(0, -1);
    let best: { file: string; score: number } | null = null;
    for (const file of files) {
      if (stemOf(file) !== stem) continue;
      const dirs = file.split("/").slice(0, -1);
      let score = 0;
      while (score < dirs.length && score < inventedDirs.length && dirs[score] === inventedDirs[score]) score++;
      if (!best || score > best.score) best = { file, score };
    }
    if (best) result[invented] = best.file;
  }
  return result;
}

/** The note sent back to the model. `closest` maps an invented path to the real file it probably meant. */
export function ungroundedPathsNudge(missing: string[], closest: Record<string, string> = {}): string {
  const listed = missing.map((m) => (closest[m] ? `${m} (the real file is ${closest[m]})` : m)).join(", ");
  return (
    `Your answer names files that do not exist in this project: ${listed}. Do not guess file names. ` +
    "Use list_directory or find_files to find the real files, read them with read_file, then answer from what they contain."
  );
}
