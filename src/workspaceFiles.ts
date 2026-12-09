import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProtectedPath } from "./protected.js";

/** Files a mention cannot send: it sends text only. Images go in with the attach button. */
export const BINARY_EXTENSION = /\.(png|jpe?g|gif|webp|bmp|ico|icns|tiff?|mp[34]|mov|avi|mkv|webm|wav|flac|ogg|pdf|zip|gz|tgz|bz2|xz|7z|rar|tar|jar|class|woff2?|ttf|otf|eot|exe|dll|so|dylib|bin|o|a|node|wasm|sqlite3?|db|gguf|onnx|pt)$/i;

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
export async function listWorkspaceFiles(root: string, options: { maxFiles?: number } = {}): Promise<string[]> {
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

