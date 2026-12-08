import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AttachedText } from "../types.js";
import { extractMentions, MAX_RANGE_LINES, parseRangeMention } from "../mentions.js";
import { isProtectedPath, redactSecrets } from "../protected.js";
import { resolveWithinWorkspace } from "../workspacePath.js";
import { readAttachment } from "./attachments.js";

/** How many mentioned files one message can send. The composer's attachment limit is the same number. */
export const MAX_MENTIONS = 5;

/** The most characters of one mentioned file that are sent. A whole large file would fill a small model's memory. */
export const MAX_MENTION_CHARS = 40_000;

/** Files a mention cannot send: it sends text only. Images go in with the attach button. */
const BINARY_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|mp[34]|mov|avi|mkv|webm|wav|flac|ogg|pdf|zip|gz|tgz|bz2|xz|7z|rar|tar|jar|class|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|o|a|node|wasm|sqlite3?|db|gguf|onnx|pt)$/i;

/** Folders the list never goes into: they are huge, generated, or hold the repository's own data. */
const SKIP_FOLDERS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "venv", ".venv", "target", "vendor", "__pycache__"]);

const DEFAULT_MAX_FILES = 5000;
/** Stops a walk of a very large tree. */
const MAX_VISITED = 50_000;

/**
 * True for a folder that is too broad to list or to read from: the home folder, a folder that
 * holds it, or the file system root. A session with no chosen folder runs in the home folder, and
 * there the list would offer files such as ~/.npmrc or ~/.kube/config, which hold secrets that the
 * protected-file rules do not name.
 */
export function isTooBroadForMentions(root: string, home: string = os.homedir()): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(home));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function depthOf(rel: string): number {
  return rel.split("/").length;
}

/**
 * The files git lists for the folder: tracked files and untracked files that .gitignore does not
 * exclude. Returns null when the folder is not a git folder, or git is not installed.
 * "core.fsmonitor=false" matters: a repository's own config can name a program that plain
 * "git ls-files" runs.
 */
function gitFiles(root: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
      (err, stdout) => resolve(err ? null : stdout.split("\0").filter(Boolean))
    );
  });
}

/** Keeps the paths that are real files now. Git still lists a tracked file that was deleted, and a submodule shows as a folder. */
async function onlyRegularFiles(root: string, candidates: string[]): Promise<string[]> {
  const keep: string[] = [];
  for (let i = 0; i < candidates.length; i += 64) {
    const batch = candidates.slice(i, i + 64);
    const stats = await Promise.all(batch.map((rel) => fs.lstat(path.join(root, rel)).catch(() => null)));
    batch.forEach((rel, j) => {
      if (stats[j]?.isFile()) keep.push(rel);
    });
  }
  return keep;
}

/**
 * Relative paths (with "/") of the files the "@" list can offer. In a git folder this is what git
 * lists, so .gitignore is followed and copies in ignored folders (build output, other checkouts) do
 * not fill the list. Elsewhere the folder is walked.
 * A file that read_file would refuse (a key, a .env file) is not listed, and a symbolic link is
 * never followed: a link can point out of the workspace.
 */
export async function listMentionableFiles(root: string, options: { maxFiles?: number } = {}): Promise<string[]> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const fromGit = await gitFiles(root);
  if (fromGit) {
    const candidates = fromGit.filter((rel) => !isProtectedPath(rel) && !BINARY_EXTENSION.test(rel)).sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
    // Shallow files first, so a cap cuts the deepest ones. Check a few more than the cap, because some may not be files.
    return (await onlyRegularFiles(root, candidates.slice(0, maxFiles + 200))).slice(0, maxFiles);
  }
  return walkFiles(root, maxFiles);
}

/** The folders that hold the listed files, each ending with "/". The "@" list offers them next to the files. */
export function foldersOf(files: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const file of files) {
    let slash = file.lastIndexOf("/");
    while (slash > 0) {
      const folder = `${file.slice(0, slash)}/`;
      if (folders.has(folder)) break;
      folders.add(folder);
      slash = file.lastIndexOf("/", slash - 1);
    }
  }
  return [...folders].sort((a, b) => depthOf(a.slice(0, -1)) - depthOf(b.slice(0, -1)) || a.localeCompare(b));
}

/** The most files one folder mention lists. A listing is names only, so this stays small for a small model. */
export const MAX_FOLDER_ENTRIES = 200;

async function walkFiles(root: string, maxFiles: number): Promise<string[]> {
  const out: string[] = [];
  let visited = 0;
  // Breadth first, so shallow files come before deep ones when the cap cuts the list.
  const queue: string[] = [""];
  while (queue.length > 0 && out.length < maxFiles && visited < MAX_VISITED) {
    const rel = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++visited > MAX_VISITED || out.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_FOLDERS.has(entry.name) && !isProtectedPath(`${childRel}/`)) queue.push(childRel);
      } else if (entry.isFile() && !isProtectedPath(childRel) && !BINARY_EXTENSION.test(childRel)) {
        out.push(childRel);
      }
    }
  }
  return out;
}

export interface SkippedMention {
  path: string;
  reason: string;
}

/**
 * Reads the files a message mentions with "@path". Every mention goes through the
 * same checks as the read_file tool: inside the workspace after links are followed,
 * and not a protected file. A file that cannot be sent is reported, never thrown, so
 * one bad mention does not stop the task.
 */
export async function resolveMentions(
  root: string,
  task: string,
  options: { alreadyAttached?: readonly AttachedText[] } = {}
): Promise<{ attachments: AttachedText[]; skipped: SkippedMention[]; notes: string[] }> {
  const attachments: AttachedText[] = [];
  const skipped: SkippedMention[] = [];
  const notes: string[] = [];
  const mentioned = extractMentions(task);
  if (mentioned.length > MAX_MENTIONS) {
    // One line for all of them: a message with thousands of "@" must not give thousands of lines.
    skipped.push({ path: `${mentioned.length - MAX_MENTIONS} more`, reason: `only ${MAX_MENTIONS} files can be mentioned in one message.` });
  }
  for (const typed of mentioned.slice(0, MAX_MENTIONS)) {
    // "@src/a.ts:10-30" names a file and some of its lines. Every check below runs on the file name alone.
    const range = parseRangeMention(typed);
    const mention = range ? range.path : typed;
    if (range && (range.start < 1 || range.end < range.start || range.end - range.start + 1 > MAX_RANGE_LINES)) {
      skipped.push({ path: typed, reason: `a line range runs from line 1 up, and holds at most ${MAX_RANGE_LINES} lines.` });
      continue;
    }
    // A protected name is refused on the name as typed, before any file is touched.
    if (isProtectedPath(mention.replace(/\\/g, "/"))) {
      skipped.push({ path: mention, reason: "this is a protected file (keys, secrets, .env, .git)." });
      continue;
    }
    const resolved = await resolveWithinWorkspace(root, mention);
    if (!resolved.ok) {
      skipped.push({ path: mention, reason: resolved.error });
      continue;
    }
    // A link inside the workspace can lead to a protected name, so check the real path too.
    if (isProtectedPath(path.relative(await realRoot(root), resolved.abs).replace(/\\/g, "/"))) {
      skipped.push({ path: mention, reason: "this is a protected file (keys, secrets, .env, .git)." });
      continue;
    }
    try {
      const stat = await fs.stat(resolved.abs);
      if (stat.isDirectory() && range) {
        skipped.push({ path: typed, reason: "a line range needs a file, not a folder." });
        continue;
      }
      if (stat.isDirectory()) {
        const listing = await folderListing(root, path.relative(await realRoot(root), resolved.abs).replace(/\\/g, "/"));
        if (!listing) {
          skipped.push({ path: mention, reason: "this folder has no files that can be listed." });
          continue;
        }
        attachments.push({ name: `${mention.replace(/\/+$/, "")}/`, content: listing.text });
        if (listing.more > 0) notes.push(`@${mention} has more files: only the first ${MAX_FOLDER_ENTRIES} names were attached.`);
        continue;
      }
      if (!stat.isFile()) {
        skipped.push({ path: mention, reason: "this is not a file." });
        continue;
      }
      const picked = await readAttachment(resolved.abs);
      if (picked.kind !== "text") {
        skipped.push({ path: mention, reason: "only text files can be mentioned." });
        continue;
      }
      // A file the person also picked with the attach button has the same name (without its folder) and the same text.
      if (!range && (options.alreadyAttached ?? []).some((a) => a.name === path.basename(mention) && a.content === picked.content)) continue;
      // The same redaction read_file applies, because the text goes to the model, which may be in the cloud.
      let content = redactSecrets(picked.content);
      if (range) {
        const lines = content.split("\n");
        if (lines[lines.length - 1] === "") lines.pop(); // the text after the last line break is not a line
        if (range.start > lines.length) {
          skipped.push({ path: typed, reason: `the file has only ${lines.length} ${lines.length === 1 ? "line" : "lines"}.` });
          continue;
        }
        const end = Math.min(range.end, lines.length);
        // Numbered, so the model can name the lines it changes and the person can check them.
        attachments.push({ name: `${mention}:${range.start}-${end}`, content: lines.slice(range.start - 1, end).map((line, i) => `${range.start + i}: ${line}`).join("\n") + "\n" });
        continue;
      }
      if (content.length > MAX_MENTION_CHARS) {
        content = `${content.slice(0, MAX_MENTION_CHARS)}\n…truncated…\n`;
        notes.push(`@${mention} is large: only its first ${MAX_MENTION_CHARS.toLocaleString("en-US")} characters were attached.`);
      }
      attachments.push({ name: mention, content });
    } catch (err) {
      // A name that is no file at all (such as "@types/node" or a decorator) is plain text, not a mistake: say nothing.
      if (err instanceof Error && "code" in err && err.code === "ENOENT") continue;
      skipped.push({ path: mention, reason: "could not be read as text." });
    }
  }
  return { attachments, skipped, notes };
}

/**
 * The names of the files in a folder, as text. The files themselves are not read: the model
 * opens the ones it needs with read_file. Only files the "@" list offers are named, so
 * ignored, generated and protected files stay out.
 */
async function folderListing(root: string, rel: string): Promise<{ text: string; more: number } | null> {
  const prefix = rel === "" ? "" : `${rel}/`;
  const inside = (await listMentionableFiles(root)).filter((f) => f.startsWith(prefix));
  if (inside.length === 0) return null;
  const shown = inside.slice(0, MAX_FOLDER_ENTRIES);
  const title = `Files in ${prefix || "the workspace root"} (${inside.length}):`;
  return { text: redactSecrets(`${title}\n${shown.map((f) => `- ${f}`).join("\n")}\n`), more: inside.length - shown.length };
}

async function realRoot(root: string): Promise<string> {
  try {
    return await fs.realpath(root);
  } catch {
    return path.resolve(root);
  }
}
