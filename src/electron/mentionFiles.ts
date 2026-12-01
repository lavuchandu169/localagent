import { promises as fs } from "node:fs";
import path from "node:path";
import type { AttachedText } from "../types.js";
import { extractMentions } from "../mentions.js";
import { isProtectedPath, redactSecrets } from "../protected.js";
import { resolveWithinWorkspace } from "../workspacePath.js";
import { readAttachment } from "./attachments.js";

/** How many mentioned files one message can send. The composer's attachment limit is the same number. */
export const MAX_MENTIONS = 5;

/** The most characters of one mentioned file that are sent. A whole large file would fill a small model's memory. */
export const MAX_MENTION_CHARS = 40_000;

/** Folders the list never goes into: they are huge, generated, or hold the repository's own data. */
const SKIP_FOLDERS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "venv", ".venv", "target", "vendor", "__pycache__"]);

const DEFAULT_MAX_FILES = 5000;
/** Stops a walk of a very large tree. */
const MAX_VISITED = 50_000;

/**
 * Relative paths (with "/") of the files the "@" list can offer.
 * A file that read_file would refuse (a key, a .env file) is not listed,
 * and a symbolic link is never followed: a link can point out of the workspace.
 */
export async function listMentionableFiles(root: string, options: { maxFiles?: number } = {}): Promise<string[]> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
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
      } else if (entry.isFile() && !isProtectedPath(childRel)) {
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
  options: { alreadyAttached?: readonly string[] } = {}
): Promise<{ attachments: AttachedText[]; skipped: SkippedMention[]; notes: string[] }> {
  const attachments: AttachedText[] = [];
  const skipped: SkippedMention[] = [];
  const notes: string[] = [];
  const already = new Set(options.alreadyAttached ?? []);
  const mentioned = extractMentions(task).filter((p) => !already.has(p));
  if (mentioned.length > MAX_MENTIONS) {
    // One line for all of them: a message with thousands of "@" must not give thousands of lines.
    skipped.push({ path: `${mentioned.length - MAX_MENTIONS} more`, reason: `only ${MAX_MENTIONS} files can be mentioned in one message.` });
  }
  for (const mention of mentioned.slice(0, MAX_MENTIONS)) {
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
      if (!stat.isFile()) {
        skipped.push({ path: mention, reason: "this is a folder, not a file." });
        continue;
      }
      const picked = await readAttachment(resolved.abs);
      if (picked.kind !== "text") {
        skipped.push({ path: mention, reason: "only text files can be mentioned." });
        continue;
      }
      // The same redaction read_file applies, because the text goes to the model, which may be in the cloud.
      let content = redactSecrets(picked.content);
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

async function realRoot(root: string): Promise<string> {
  try {
    return await fs.realpath(root);
  } catch {
    return path.resolve(root);
  }
}
