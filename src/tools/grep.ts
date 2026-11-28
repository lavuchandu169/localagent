import { promises as fs } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Tool, ToolContext } from "../types.js";
import { redactSecrets, isProtectedPath } from "../protected.js";
import { resolveWithinWorkspace } from "../workspacePath.js";

interface Input {
  pattern: string;
  path?: string;
}

const IGNORE = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "venv", ".venv", "target", "vendor"]);

/**
 * Security audit finding C2, confirmed live: without a `--` separator,
 * a pattern starting with "-" is read by ripgrep as a FLAG, not a search
 * string — `--pre=sh` makes rg run `sh <file>` on every file it scans,
 * executing arbitrary shell code even though `grep` is a READ-permission
 * tool that's auto-allowed in every mode, including PLAN. `--` is
 * ripgrep's own documented end-of-options marker: everything after it
 * (the pattern, then the search path) is always positional, never parsed
 * as a flag, however it's spelled. Exported so a test can pin this
 * directly without depending on a real `rg` binary being on PATH.
 */
export function buildRipgrepArgs(pattern: string): string[] {
  return ["--line-number", "--no-heading", "-m", "200", "--", pattern, "."];
}

function tryRipgrep(pattern: string, cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("rg", buildRipgrepArgs(pattern), { cwd });
    } catch {
      resolve(null); // spawn can throw at once (for example when cwd is not a directory)
      return;
    }
    let out = "";
    let failed = false;
    proc.stdout?.on("data", (d) => (out += d.toString()));
    proc.on("error", () => {
      failed = true;
      resolve(null);
    });
    proc.on("close", (code) => {
      if (failed) return;
      if (code === null || code > 1) resolve(null);
      else resolve(out);
    });
  });
}

/** Drops ripgrep result lines ("path:line:text") that belong to a protected file. `baseRel` is the searched folder, from the workspace root. */
export function dropProtectedLines(output: string, baseRel: string): string {
  return output
    .split("\n")
    .filter((line) => {
      const file = /^(.*?):\d+:/.exec(line)?.[1];
      if (file === undefined) return true;
      const fromRoot = [baseRel, file.replace(/^\.\//, "")].filter(Boolean).join("/");
      return !isProtectedPath(fromRoot);
    })
    .join("\n");
}

const MAX_MATCHES = 200;

// Performance finding (code-review-and-quality pass): the JS fallback loads
// an ENTIRE file into memory before testing a single line against the
// pattern (ripgrep, the primary path above, streams and never does this) —
// a single large binary or data file in the tree could balloon memory for
// no benefit, since nothing here wants matches out of a binary anyway.
const MAX_SEARCHABLE_FILE_BYTES = 2 * 1024 * 1024; // 2MB

/** A NUL byte in the first chunk is the same binary heuristic git itself
 * uses (`core.bigFileThreshold`/`.gitattributes -diff` aside) — real text
 * source never legitimately contains one, and reading it as "utf8" doesn't
 * throw (it silently produces replacement characters), so the old code's
 * `catch { skip }` never actually caught a binary file this way. */
async function looksBinary(abs: string): Promise<boolean> {
  const handle = await fs.open(abs, "r");
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/**
 * Security audit final-review Important #5, confirmed live: this is the
 * COMMON path for most users (ripgrep is rarely pre-installed), and it
 * previously followed any symlink it happened to walk into — Dirent's
 * own isDirectory()/isFile() reflect the LINK itself (lstat semantics),
 * not its target, so a symlink to a file fell into the `else` branch
 * below and fs.readFile happily followed it straight outside the
 * workspace. It also never skipped protected paths at all, unlike
 * read_file's isProtectedPath check — searching ".env"/"id_rsa"/etc. and
 * handing a match's surrounding text into model context.
 *
 * Performance finding (code-review-and-quality pass): the walk used to
 * keep recursing and reading every remaining file in the tree even after
 * MAX_MATCHES was already reached — the per-line push was capped, but the
 * work to get there wasn't. `done` short-circuits both the directory
 * recursion and the per-file loop the moment the cap is hit.
 */
async function jsFallbackGrep(pattern: string, root: string, onlyName?: string, baseRel = ""): Promise<string> {
  const re = new RegExp(pattern);
  const lines: string[] = [];
  async function walk(dir: string) {
    if (lines.length >= MAX_MATCHES) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (lines.length >= MAX_MATCHES) return;
      if (onlyName !== undefined && e.name !== onlyName) continue;
      if (IGNORE.has(e.name)) continue;
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      // The protected-path patterns include directory prefixes (".ssh/", ".aws/"), so the
      // check needs the path from the workspace root, not from the folder being searched.
      if (isProtectedPath(baseRel ? `${baseRel}/${rel}` : rel)) continue;
      if (e.isDirectory()) {
        await walk(abs);
      } else {
        try {
          const stat = await fs.stat(abs);
          if (stat.size > MAX_SEARCHABLE_FILE_BYTES) continue;
          if (await looksBinary(abs)) continue;
          const content = await fs.readFile(abs, "utf8");
          const fileLines = content.split("\n");
          for (let i = 0; i < fileLines.length && lines.length < MAX_MATCHES; i++) {
            if (re.test(fileLines[i]!)) lines.push(`${rel}:${i + 1}:${fileLines[i]}`);
          }
        } catch {
          /* unreadable, skip */
        }
      }
    }
  }
  await walk(root);
  return lines.join("\n");
}

export const grepTool: Tool<Input, { matches: string }> = {
  name: "grep",
  description: "Search file contents for a regex pattern within the workspace, or within one file when path is a file.",
  permission: "READ",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regex pattern to search for" },
      path: { type: "string", description: "Subdirectory or file to restrict search to, default '.'" },
    },
    required: ["pattern"],
  },
  async execute(input, ctx: ToolContext) {
    // Security audit finding H1: grep previously had no workspace
    // containment check at all (unlike read_file/edit_file) — a path like
    // "/Users/<you>/.ssh" searched anywhere on disk, always allowed.
    const resolved = await resolveWithinWorkspace(ctx.workspaceRoot, input.path ?? ".");
    if (!resolved.ok) {
      return { ok: false, output: null, error: resolved.error };
    }
    const root = resolved.abs;
    const realWorkspace = await fs.realpath(ctx.workspaceRoot).catch(() => path.resolve(ctx.workspaceRoot));
    const baseRel = path.relative(realWorkspace, root).split(path.sep).join("/");
    // Searching a protected file, or a folder inside a protected folder, finds nothing.
    if (baseRel && (isProtectedPath(baseRel) || isProtectedPath(`${baseRel}/`))) {
      return { ok: true, output: { matches: "(no matches)" } };
    }
    // A model often passes one file as the path. Search just that file with
    // the JS search, which applies the protected-path check (ripgrep given a
    // file by name would not skip a protected file).
    const target = await fs.stat(root).catch(() => null);
    if (target?.isFile()) {
      try {
        const matches = await jsFallbackGrep(input.pattern, path.dirname(root), path.basename(root), path.relative(realWorkspace, path.dirname(root)).split(path.sep).join("/"));
        return { ok: true, output: { matches: redactSecrets(matches) || "(no matches)" } };
      } catch (err: any) {
        return { ok: false, output: null, error: `Invalid regex pattern: ${err.message}` };
      }
    }
    let result = await tryRipgrep(input.pattern, root);
    if (result !== null) result = dropProtectedLines(result, baseRel);
    if (result === null) {
      // Code-review finding: jsFallbackGrep's `new RegExp(pattern)` had no
      // try/catch. grep is a READ tool, auto-allowed in every permission
      // mode including PLAN, so a malformed-but-plausible pattern from the
      // model (an unterminated group, a bad quantifier range) was
      // reachable with zero user interaction — and this is the COMMON
      // path, not a rare one: it's reached whenever rg isn't installed at
      // all, or when rg's own Rust regex engine rejects the pattern and
      // falls through by design. Nothing between here and
      // sessionRegistry.ts's top-level handler caught the resulting
      // SyntaxError, so one bad pattern ended the whole task.
      try {
        result = await jsFallbackGrep(input.pattern, root, undefined, baseRel);
      } catch (err: any) {
        return { ok: false, output: null, error: `Invalid regex pattern: ${err.message}` };
      }
    }
    // Security audit finding H1: grep never redacted secrets in its
    // output, unlike read_file — a pattern matching a real credential's
    // surrounding text (e.g. searching for "API_KEY") handed the raw
    // secret straight into model context.
    return { ok: true, output: { matches: redactSecrets(result) || "(no matches)" } };
  },
};
