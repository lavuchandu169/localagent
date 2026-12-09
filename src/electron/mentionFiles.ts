import { promises as fs } from "node:fs";
import path from "node:path";
import type { AttachedText } from "../types.js";
import { extractMentions, MAX_RANGE_LINES, parseRangeMention } from "../mentions.js";
import { isProtectedPath, redactSecrets } from "../protected.js";
import { resolveWithinWorkspace } from "../workspacePath.js";
import { foldersOf, isTooBroadForMentions, listWorkspaceFiles, BINARY_EXTENSION } from "../workspaceFiles.js";

// The file list is shared with the code search, so it lives in workspaceFiles.ts. These names stay for the mention code.
export { foldersOf, isTooBroadForMentions };
export const listMentionableFiles = listWorkspaceFiles;
import { readAttachment } from "./attachments.js";
import { formatHits, indexFor } from "../codeSearch.js";

/** "@codebase" is not a file. It stands for the places in the project that match the rest of the message. */
export const CODEBASE_MENTION = "codebase";
/** How many places "@codebase" attaches. A small model has a small memory, so the list is short. */
const CODEBASE_RESULTS = 5;

/** How many mentioned files one message can send. The composer's attachment limit is the same number. */
export const MAX_MENTIONS = 5;

/** The most characters of one mentioned file that are sent. A whole large file would fill a small model's memory. */
export const MAX_MENTION_CHARS = 40_000;

/** The most files one folder mention lists. A listing is names only, so this stays small for a small model. */
export const MAX_FOLDER_ENTRIES = 200;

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
    if (mention === CODEBASE_MENTION) {
      // The question is the message without its mentions: "where do we retry payments in @codebase".
      const question = task.replace(/(?:^|\s)@[^\s@]+/g, " ").trim();
      const hits = question === "" ? [] : (await indexFor(root)).search(question, CODEBASE_RESULTS);
      if (hits.length === 0) {
        skipped.push({ path: mention, reason: question === "" ? "write what to look for, next to @codebase." : "no place in the project matches those words." });
      } else {
        attachments.push({ name: "codebase search", content: `Places in the project that match "${question.slice(0, 200)}":\n\n${formatHits(hits)}\n` });
      }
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
