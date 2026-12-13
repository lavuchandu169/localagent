import { promises as fs } from "node:fs";
import path from "node:path";
import { isWithin } from "./workspacePath.js";

const MAX_REPORTED = 5;

// A path with a folder and a file extension, such as src/payments/retry.js. It
// must start the text or follow a space, a quote, a bracket or a backtick, so the
// tail of a web address (example.com/a/b.js) is not read as a project path.
const PATH_RE = /(?:^|[\s`'"(\[])((?:\.{1,2}\/)?(?:[\w@.-]+\/)+[\w@.-]+\.(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{1,6})(?=[\s`'")\],.:;!?]|$)/g;

// A file name with no folder, such as payment.config.ts. Only code, data and doc extensions count.
const BARE_RE = /(?:^|[\s`'"(\[])([\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|py|go|rs|java|kt|rb|php|cc?|cpp|h|cs|swift|json|ya?ml|toml|md|s?css|html|sh|sql))(?=[\s`'")\],.:;!?]|$)/g;

/** True for a question about the open project ("in this project", "this codebase"), where a named file is a claim about real files. */
export function asksAboutThisProject(task: string): boolean {
  return /\b(this|the|my|our)\s+(project|repo|repository|codebase|code\s?base|workspace|app|folder)\b/i.test(task);
}

/**
 * True for a question about what the open folder holds ("what's in my project folder",
 * "list the files here"). The answer is a folder listing, so the app can run it before the
 * model's first turn. Seen with a real 3B model: it asked the user for the folder path
 * instead of calling list_directory, and a 7B model said it had no access to the files.
 */
export function asksWhatIsInFolder(task: string, workspaceRoot?: string): boolean {
  const t = task.trim();
  if (t.length > 200) return false; // a long task is about something else
  // A task that names a file ("what's in my app.py") is about that file, not the folder.
  if (/\b[\w-]+\.[a-z]{1,5}\b/i.test(t.replace(/\b(?:e\.g|i\.e)\./gi, ""))) return false;
  const place = "(?:project|workspace|folder|director(?:y|ies)|repo|repository|codebase|code\\s?base)";
  const inPlace = new RegExp(`\\b(?:what(?:['’]s|\\s+is|\\s+are)?|which|show|list|see|tell\\s+me|view)\\b[^.?!]{0,40}\\b(?:in|inside|of|within)\\s+(?:my|the|this|our|your)?\\s*${place}\\b`, "i");
  const listFiles = new RegExp(`\\b(?:list|show|see)\\b[^.?!]{0,20}\\b(?:files|folders)\\b|\\bwhat\\s+files\\b|\\b(?:project|folder|workspace|directory)\\s+(?:structure|contents|layout)\\b`, "i");
  // Seen with a real 3B model: "see what's in that give me structure" got "please provide the directory".
  const inThat = /\bwhat(?:['’]s|\s+is|\s+are)?\s+(?:in|inside)\s+(?:that|there|it|here|this)\b/i;
  const structure = /\b(?:give|show|see|tell|list|print|display|get)\b[^.?!]{0,30}\b(?:structure|tree|layout)\b/i;
  if (inPlace.test(t) || listFiles.test(t) || inThat.test(t) || structure.test(t)) return true;
  // The task is the open folder's own path, such as "i mean /Users/me/project".
  if (workspaceRoot !== undefined) {
    const root = workspaceRoot.replace(/[\\/]+$/, "").toLowerCase();
    const rest = t.toLowerCase().replace(root, "").replace(/[\s"'`.,:;!?]|\bi\s+mean\b|\b(?:p\/s|the|folder|path|directory|my|in|at|is|here)\b/g, "");
    if (root.length > 3 && t.toLowerCase().includes(root) && rest.length === 0) return true;
  }
  return false;
}

/**
 * True when the task asks what the open project IS or DOES, not just what is in it:
 * "tell me what it is with detailed information", "what are those files", "describe my project".
 * A list of file names does not answer that question. A 3B model printed the list again,
 * three times in a row. The app reads the README and the main file so the model has
 * something real to describe.
 */
export function asksAboutProject(task: string, workspaceRoot?: string): boolean {
  const t = task.trim();
  if (t.length > 200) return false;
  if (/\b[\w-]+\.[a-z]{1,5}\b/i.test(t.replace(/\b(?:e\.g|i\.e)\./gi, ""))) return false; // about one named file
  const describe = /\b(?:what\s+(?:is|are|does)\s+(?:it|this|that|those|these|my|the)\b|what\s+(?:it|this|that)\s+(?:is|does)\b|tell\s+me\s+about\b|describe\b|explain\b|overview\b|summar(?:y|ize|ise)\b|detail(?:s|ed)?\b|(?:scan|explore|analy[sz]e|inspect|investigate|go\s+through|look\s+(?:at|through))\s+(?:\w+\s+){0,2}?(?:entire|entair|whole|all|my|the|this)\b|brief\b|about\s+(?:my|the|this)\s+(?:project|app|workspace|folder|code|repo))/i;
  const place = /\b(?:project|workspace|folder|director(?:y|ies)|repo|repository|codebase|code\s?base|app|application|files)\b/i;
  return describe.test(t) && (place.test(t) || asksWhatIsInFolder(t, workspaceRoot));
}

const OVERVIEW_FILES = ["readme.md", "readme", "readme.txt", "package.json", "pyproject.toml", "requirements.txt", "cargo.toml", "go.mod", "app.py", "main.py", "index.js", "server.js", "main.go", "main.rs"];

/**
 * The files worth reading to describe a project, from a folder listing: the README first,
 * then a manifest or the main file. Only top-level names, at most `max`, in a fixed order.
 */
export function overviewFilesIn(entries: string[], max = 3): string[] {
  const top = new Map<string, string>();
  for (const e of entries) if (!e.includes("/")) top.set(e.toLowerCase(), e);
  const found: string[] = [];
  for (const name of OVERVIEW_FILES) {
    const real = top.get(name);
    if (real && !found.includes(real)) found.push(real);
    if (found.length >= max) break;
  }
  return found;
}

/** The file paths a reply names (a folder, a file name and an extension), each once, in order. With `bareNames`, file names with no folder are included too. */
export function pathsNamedIn(text: string, options: { bareNames?: boolean } = {}): string[] {
  const found: string[] = [];
  const add = (candidate: string) => {
    if (!found.includes(candidate)) found.push(candidate);
  };
  for (const match of text.matchAll(PATH_RE)) add(match[1]!);
  if (options.bareNames) for (const match of text.matchAll(BARE_RE)) add(match[1]!);
  return found;
}

/**
 * The paths in a reply that do not exist in the workspace. A model that has
 * not looked at the project often invents plausible ones ("src/retry/retry.ts").
 * A path named in `knownText` is not counted: the user's own message (it may be
 * a file the user wants made) and the model's own tool calls (it may have just
 * deleted the file or looked for it).
 */
export async function missingPathsNamedIn(reply: string, knownText: string, workspaceRoot: string, options: { bareNames?: boolean } = {}): Promise<string[]> {
  const root = path.resolve(workspaceRoot);
  const missing: string[] = [];
  let basenames: Set<string> | null = null;
  for (const rel of pathsNamedIn(reply, options)) {
    if (knownText.includes(rel)) continue;
    if (!rel.includes("/")) {
      // A name with no folder is real if any file in the project has it.
      basenames ??= new Set((await listFiles(root)).map((f) => path.posix.basename(f)));
      if (!basenames.has(rel)) {
        missing.push(rel);
        if (missing.length >= MAX_REPORTED) break;
      }
      continue;
    }
    const abs = path.resolve(root, rel);
    if (!isWithin(abs, root)) continue; // outside the workspace: not ours to judge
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
    if (abs === root || !isWithin(abs, root)) continue;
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

/** The line shown under an answer that still names files that do not exist after the checks ran out. It starts with "Warning:" so the interface can draw it as a warning. */
export function ungroundedWarning(missing: string[]): string {
  return `Warning: this answer names ${missing.length === 1 ? "a file" : "files"} that ${missing.length === 1 ? "does" : "do"} not exist in this project (${missing.join(", ")}). The model may be guessing. A larger model is more reliable for questions about a project.`;
}
