import { promises as fs } from "node:fs";
import path from "node:path";
import { isProtectedPath, redactSecrets } from "./protected.js";
import { isTooBroadForMentions, listWorkspaceFiles } from "./workspaceFiles.js";

/**
 * Search of a workspace by meaning-in-words: "where do we retry a payment?" finds the files and
 * lines about retries and payments, even when no line holds that exact phrase. It is a keyword
 * ranking (BM25) over chunks of the files, built in memory when first used. It needs no model, no
 * download and no extra package, so it works the same with a 3B local model and a cloud model.
 */

/** Lines in one chunk, and how many lines two chunks share so a match at a border is not lost. */
const CHUNK_LINES = 30;
const CHUNK_OVERLAP = 6;
/** Limits that keep the index small on a big project. */
const MAX_FILES = 4000;
const MAX_FILE_BYTES = 200_000;
const MAX_TOTAL_BYTES = 40_000_000;
const MAX_LINE_CHARS = 400;

const STOPWORDS = new Set(
  "a an and are as at be by do does for from how i in is it of on or that the this to was we what when where which who why with you your can use used using into has have not but if then else return const let var function class new".split(" ")
);

/** Splits text into lowercase search words. "retryPayment_v2" gives retry, payment, v2 and the whole word. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const word of text.match(/[A-Za-z0-9_$]+/g) ?? []) {
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[\s_$]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 2 && !STOPWORDS.has(p));
    out.push(...parts);
    const whole = word.toLowerCase();
    if (parts.length > 1 && whole.length >= 3) out.push(whole);
  }
  return out;
}

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/i;
const TEST_PENALTY = 0.8;

export interface SearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  /** The chunk's lines, with the line number of the first one in startLine. */
  text: string;
}

interface Chunk {
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  length: number;
  terms: Map<string, number>;
}

/** Cuts a file into overlapping chunks of lines. */
export function chunkText(rel: string, text: string): Chunk[] {
  const lines = text.split("\n").map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l));
  const chunks: Chunk[] = [];
  const step = CHUNK_LINES - CHUNK_OVERLAP;
  for (let start = 0; start < lines.length; start += step) {
    const slice = lines.slice(start, start + CHUNK_LINES);
    const body = slice.join("\n");
    if (body.trim() === "") continue;
    const terms = new Map<string, number>();
    // The file's own path counts as words of every chunk, so a query that names a folder or file finds it.
    for (const t of [...tokenize(body), ...tokenize(rel)]) terms.set(t, (terms.get(t) ?? 0) + 1);
    chunks.push({ path: rel, startLine: start + 1, endLine: start + slice.length, text: body, length: terms.size === 0 ? 1 : [...terms.values()].reduce((a, b) => a + b, 0), terms });
    if (start + CHUNK_LINES >= lines.length) break;
  }
  return chunks;
}

export class CodeIndex {
  private readonly chunks: Chunk[] = [];
  private readonly docFreq = new Map<string, number>();
  private avgLength = 1;
  fileCount = 0;

  addFile(rel: string, text: string): void {
    const chunks = chunkText(rel, text);
    if (chunks.length === 0) return;
    this.fileCount++;
    for (const chunk of chunks) {
      this.chunks.push(chunk);
      for (const term of chunk.terms.keys()) this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1);
    }
  }

  /** Call once after the last addFile. */
  finish(): void {
    this.avgLength = this.chunks.length === 0 ? 1 : this.chunks.reduce((a, c) => a + c.length, 0) / this.chunks.length;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  /** The best chunks for a question, best first. At most one chunk per file unless `perFile` says more. */
  search(query: string, limit = 6, perFile = 1): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0 || this.chunks.length === 0) return [];
    const n = this.chunks.length;
    const k1 = 1.4;
    const b = 0.75;
    const scored: { chunk: Chunk; score: number }[] = [];
    for (const chunk of this.chunks) {
      let score = 0;
      for (const term of terms) {
        const tf = chunk.terms.get(term);
        if (!tf) continue;
        const df = this.docFreq.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * chunk.length) / this.avgLength)));
      }
      // A question about "where" is usually about the code, not its test: tests rank a little lower.
      if (score > 0) scored.push({ chunk, score: TEST_PATH.test(chunk.path) ? score * TEST_PENALTY : score });
    }
    scored.sort((x, y) => y.score - x.score || x.chunk.path.localeCompare(y.chunk.path) || x.chunk.startLine - y.chunk.startLine);
    const perFileCount = new Map<string, number>();
    const hits: SearchHit[] = [];
    for (const { chunk, score } of scored) {
      const seen = perFileCount.get(chunk.path) ?? 0;
      if (seen >= perFile) continue;
      perFileCount.set(chunk.path, seen + 1);
      hits.push({ path: chunk.path, startLine: chunk.startLine, endLine: chunk.endLine, score: Math.round(score * 100) / 100, text: chunk.text });
      if (hits.length >= limit) break;
    }
    return hits;
  }
}

/** Why a workspace cannot be searched, or null when it can. */
export function searchRefusal(root: string): string | null {
  return isTooBroadForMentions(root) ? "This folder is too broad to search: it is your home folder or holds it. Choose a project folder first." : null;
}

interface Cached {
  signature: string;
  index: CodeIndex;
}
const cache = new Map<string, Cached>();

/** A cheap fingerprint of the files: when a file is added, removed or saved again, it changes. */
async function signatureOf(root: string, files: readonly string[]): Promise<string> {
  let sum = 0;
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64);
    const stats = await Promise.all(batch.map((rel) => fs.lstat(path.join(root, rel)).catch(() => null)));
    for (const st of stats) if (st) sum = (sum + Math.floor(st.mtimeMs) + st.size) % 1_000_000_007;
  }
  return `${files.length}:${sum}`;
}

/**
 * True when the file, after every link in its path is followed, is still inside the workspace and is
 * not a protected file. The file list never holds a link, but a check here does not depend on that.
 */
export async function isRealFileInside(realRoot: string, root: string, rel: string): Promise<boolean> {
  try {
    const real = await fs.realpath(path.join(root, rel));
    const inside = path.relative(realRoot, real);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) return false;
    return !isProtectedPath(inside.split(path.sep).join("/"));
  } catch {
    return false;
  }
}

/**
 * The index of a workspace, built on first use and rebuilt when a file changes. Protected files
 * (keys, .env, .git), binary files, ignored files and symbolic links are never read.
 */
export async function indexFor(root: string): Promise<CodeIndex> {
  const key = path.resolve(root);
  const files = (await listWorkspaceFiles(root, { maxFiles: MAX_FILES })).filter((f) => !isProtectedPath(f));
  const signature = await signatureOf(root, files);
  const cached = cache.get(key);
  if (cached && cached.signature === signature) return cached.index;
  const index = new CodeIndex();
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  let total = 0;
  for (const rel of files) {
    if (total > MAX_TOTAL_BYTES) break;
    if (!(await isRealFileInside(realRoot, root, rel))) continue;
    try {
      const st = await fs.lstat(path.join(root, rel));
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      const buf = await fs.readFile(path.join(root, rel));
      if (buf.subarray(0, 4096).includes(0)) continue; // a NUL byte: not a text file
      total += buf.length;
      // Redacted before it is cut into chunks and before long lines are shortened, so a secret never sits half-cut in the index.
      index.addFile(rel, redactSecrets(buf.toString("utf8")));
    } catch {
      // A file that cannot be read now is left out.
    }
  }
  index.finish();
  cache.set(key, { signature, index });
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  return index;
}

/** The most characters of search results one call returns. */
export const MAX_RESULT_CHARS = 12_000;

/** Search results as text for the model, with the same secret redaction read_file applies. */
export function formatHits(hits: readonly SearchHit[]): string {
  const blocks: string[] = [];
  let used = 0;
  for (const hit of hits) {
    const numbered = hit.text
      .split("\n")
      .map((line, i) => `${hit.startLine + i}: ${line}`)
      .join("\n");
    const block = redactSecrets(`${hit.path} (lines ${hit.startLine}-${hit.endLine})\n${numbered}`);
    if (used + block.length > MAX_RESULT_CHARS && blocks.length > 0) break;
    blocks.push(block.length > MAX_RESULT_CHARS ? block.slice(0, MAX_RESULT_CHARS) : block);
    used += block.length;
  }
  return blocks.join("\n\n");
}
