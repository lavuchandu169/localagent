/**
 * @-mentions in the task box. Typing "@" opens a list of the workspace's
 * files; a finished message that holds "@src/agent.ts" sends that file's
 * text with the task. This file holds only the text rules, with no file
 * access, so the renderer and the main process share one definition of
 * what a mention is. Reading the files is src/electron/mentionFiles.ts.
 */

export interface ActiveMention {
  /** Index of the "@". */
  start: number;
  /** Index just after the last typed character (the caret). */
  end: number;
  /** What was typed after the "@", up to the caret. */
  query: string;
}

/** Characters that end a sentence, not a file name, when they come last. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"`]+$/;

/** The "@word" the caret is in, or null when the caret is not in one. A "@" in the middle of a word (an email address) does not count. */
export function activeMention(text: string, caret: number): ActiveMention | null {
  if (caret < 0 || caret > text.length) return null;
  let start = caret;
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--;
  if (text[start] !== "@") return null;
  const query = text.slice(start + 1, caret);
  if (query.includes("@")) return null;
  return { start, end: caret, query };
}

/** Every distinct path written as "@path" in a message, in order. */
export function extractMentions(text: string): string[] {
  const found: string[] = [];
  // The "@" must follow the start, a space, or an opening bracket or quote: "(@a.ts)".
  for (const match of text.matchAll(/(?:^|[\s(\[{'"`])@([^\s@]+)/g)) {
    const path = match[1]!.replace(TRAILING_PUNCTUATION, "");
    if (path && !found.includes(path)) found.push(path);
  }
  return found;
}

/** True when every letter of `needle` appears in `haystack` in the same order. */
function isSubsequence(needle: string, haystack: string): boolean {
  let n = 0;
  for (let h = 0; h < haystack.length && n < needle.length; h++) {
    if (haystack[h] === needle[n]) n++;
  }
  return n === needle.length;
}

/** A lower score is a better match. null means no match. */
function scorePath(query: string, filePath: string): number | null {
  const path = filePath.toLowerCase();
  // A folder ends with "/": its name is the last part before that.
  const bare = path.endsWith("/") ? path.slice(0, -1) : path;
  const name = bare.slice(bare.lastIndexOf("/") + 1);
  const depth = bare.split("/").length - 1;
  if (query === "") return depth * 100 + path.length;
  if (name === query) return 0 + path.length / 1000;
  if (path === query) return 1;
  if (name.startsWith(query)) return 10 + path.length / 1000;
  if (name.includes(query)) return 20 + path.length / 1000;
  if (path.includes(query)) return 30 + path.length / 1000;
  if (isSubsequence(query, name)) return 40 + path.length / 1000;
  if (isSubsequence(query, path)) return 50 + path.length / 1000;
  return null;
}

/** The files to show for what was typed after the "@": best match first, at most `limit`. */
export function rankPaths(query: string, paths: readonly string[], limit = 8): string[] {
  const q = query.toLowerCase();
  const scored: { path: string; score: number }[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    const score = scorePath(q, path);
    if (score !== null) scored.push({ path, score });
  }
  scored.sort((a, b) => a.score - b.score || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
}

/** Puts the chosen file in place of what was typed, with one space after it. Returns the new text and where the caret goes. */
export function applyMention(text: string, mention: ActiveMention, path: string): { text: string; caret: number } {
  const before = text.slice(0, mention.start);
  const after = text.slice(mention.end);
  const insert = `@${path}`;
  if (/^\s/.test(after)) {
    // A space already follows: keep it, and put the caret after it.
    return { text: before + insert + after, caret: before.length + insert.length + 1 };
  }
  return { text: `${before}${insert} ${after}`, caret: before.length + insert.length + 1 };
}

/** Splits a listed path into the name to show and the folder it is in. A folder ("src/electron/") keeps its "/" on the name. */
export function splitMentionPath(listed: string): { name: string; dir: string } {
  const isFolder = listed.endsWith("/");
  const bare = isFolder ? listed.slice(0, -1) : listed;
  const slash = bare.lastIndexOf("/");
  return { name: bare.slice(slash + 1) + (isFolder ? "/" : ""), dir: slash >= 0 ? bare.slice(0, slash) : "" };
}

/** True when a mention reads like a file (it has a folder or an extension), not a handle or a decorator such as "@Injectable". */
export function looksLikeFilePath(mention: string): boolean {
  return mention.includes("/") || /\.[A-Za-z0-9]+$/.test(mention);
}

/** The most lines a "@file:10-30" mention can attach. A range this long is already a whole function or class. */
export const MAX_RANGE_LINES = 400;

/** "src/a.ts:10-30" or "src/a.ts:10": the file and the lines, counted from 1. Null when the mention has no range. */
export function parseRangeMention(mention: string): { path: string; start: number; end: number } | null {
  const m = /^(.+?):(\d{1,7})(?:-(\d{1,7}))?$/.exec(mention);
  if (!m) return null;
  const start = Number(m[2]);
  const end = m[3] === undefined ? start : Number(m[3]);
  return { path: m[1]!, start, end };
}
