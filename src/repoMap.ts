import { promises as fs } from "node:fs";
import path from "node:path";
import { isProtectedPath } from "./protected.js";
import { isRealFileInside } from "./codeSearch.js";
import { listWorkspaceFiles } from "./workspaceFiles.js";

/**
 * A short map of a project's code: each file with its main functions and classes, the files that
 * other files use most first. A small model that has only seen a list of file names cannot say
 * how the project fits together; this gives it the shape without reading every file. It is a light
 * version of the "repo map" idea (aider ranks files by how often others refer to them): a regex
 * for top-level names, and a count of the other files that use those names. No model, no download.
 */

const MAX_FILES = 800;
const MAX_FILE_BYTES = 200_000;
const MAX_TOTAL_BYTES = 8_000_000;
const MAX_SYMBOLS_PER_FILE = 8;

/** The pattern that finds a top-level name in each language; group 1 is the name. */
const SYMBOL_PATTERNS: Record<string, RegExp[]> = {
  py: [/^(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^class\s+([A-Za-z_]\w*)/gm],
  js: [/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm, /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm, /^export\s+(?:const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm, /^type\s+([A-Za-z_]\w*)/gm],
  rs: [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/gm],
  java: [/^\s*(?:public\s+|private\s+|protected\s+|abstract\s+|final\s+|static\s+)*(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/gm],
  rb: [/^\s*(?:def|class|module)\s+([A-Za-z_]\w*[?!]?)/gm],
  php: [/^\s*(?:abstract\s+|final\s+)?(?:function|class|interface|trait)\s+([A-Za-z_]\w*)/gm],
};
const LANGUAGE_OF: Record<string, keyof typeof SYMBOL_PATTERNS> = {
  py: "py", ts: "js", tsx: "js", js: "js", jsx: "js", mjs: "js", cjs: "js", go: "go", rs: "rs", java: "java", kt: "java", rb: "rb", php: "php",
};

/** Names that tell nothing about a project, so a count of files that use them would be noise. */
const COMMON_NAMES = new Set(["main", "init", "run", "test", "get", "set", "app", "index", "default", "constructor", "setup", "handler"]);

/** The top-level names a file defines, in file order, each once. */
export function symbolsOf(rel: string, text: string): string[] {
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  const language = LANGUAGE_OF[ext];
  if (!language) return [];
  const found: { name: string; at: number }[] = [];
  for (const pattern of SYMBOL_PATTERNS[language]!) {
    for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
      if (match[1] && !found.some((f) => f.name === match[1])) found.push({ name: match[1], at: match.index ?? 0 });
    }
  }
  return found.sort((a, b) => a.at - b.at).map((f) => f.name);
}

interface FileInfo {
  rel: string;
  symbols: string[];
  words: Set<string>;
}

/**
 * The map text, or "" when the project has too little code to need one. Protected files, binary
 * files, large files and links are never read. `maxChars` caps the result.
 */
export async function buildRepoMap(root: string, maxChars: number): Promise<string> {
  const files = (await listWorkspaceFiles(root, { maxFiles: MAX_FILES })).filter((f) => !isProtectedPath(f) && LANGUAGE_OF[f.split(".").pop()?.toLowerCase() ?? ""] !== undefined);
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const infos: FileInfo[] = [];
  let total = 0;
  for (const rel of files) {
    if (total > MAX_TOTAL_BYTES) break;
    if (!(await isRealFileInside(realRoot, root, rel))) continue;
    try {
      const st = await fs.lstat(path.join(root, rel));
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const text = await fs.readFile(path.join(root, rel), "utf8");
      total += st.size;
      infos.push({ rel, symbols: symbolsOf(rel, text), words: new Set(text.match(/[A-Za-z_$][\w$]*/g) ?? []) });
    } catch {
      // A file that cannot be read now is left out.
    }
  }
  if (infos.length < 3) return "";

  // How many OTHER files use the names a file defines: the more, the more central the file.
  const rank = new Map<string, number>();
  for (const info of infos) {
    const names = info.symbols.filter((s) => !COMMON_NAMES.has(s.toLowerCase()) && s.length > 2);
    let users = 0;
    for (const other of infos) {
      if (other === info) continue;
      if (names.some((n) => other.words.has(n))) users++;
    }
    rank.set(info.rel, users);
  }
  const ordered = infos.filter((i) => i.symbols.length > 0).sort((a, b) => (rank.get(b.rel) ?? 0) - (rank.get(a.rel) ?? 0) || a.rel.localeCompare(b.rel));
  if (ordered.length === 0) return "";

  const lines: string[] = [];
  const HEADER_ROOM = 120; // the header line, so `maxChars` covers the whole result
  let used = HEADER_ROOM;
  let shown = 0;
  for (const info of ordered) {
    const extra = info.symbols.length - MAX_SYMBOLS_PER_FILE;
    const line = `${info.rel}: ${info.symbols.slice(0, MAX_SYMBOLS_PER_FILE).join(", ")}${extra > 0 ? ` (+${extra} more)` : ""}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown === 0) return "";
  const header = `Map of the project's code (${shown} of ${ordered.length} files with code; the files other files use most come first):`;
  return `${header}\n${lines.join("\n")}`;
}
