import { promises as fs } from "node:fs";
import path from "node:path";
import { buildRepoMap } from "./repoMap.js";
import { isTooBroadForMentions, listWorkspaceFiles } from "./workspaceFiles.js";

/**
 * /init: writes a first AGENTS.md for the open project, so every later task starts with the
 * project's own facts (the agent already reads AGENTS.md, CLAUDE.md and .cursorrules). The app
 * builds it from files it can read, with no model, so a small local model cannot invent anything:
 * the README's first paragraph, the package.json scripts, the entry point and a map of the code.
 */

/** The names a project's instruction file may already have. /init never writes over, or next to, one of them. */
const EXISTING_NAMES = ["AGENTS.md", "CLAUDE.md", ".cursorrules"];
const SCRIPTS_SHOWN = ["dev", "start", "build", "test", "lint", "format", "typecheck"];
const ENTRY_POINTS = ["app.py", "main.py", "manage.py", "index.js", "server.js", "main.go", "main.rs", "src/index.ts", "src/main.ts", "src/main.py"];

/** The first paragraph of prose in a README: no headings, badges, images, links-only lines or code. */
export function firstParagraph(readme: string, maxChars = 400): string {
  const blocks = readme.replace(/\r\n/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const text = block.trim();
    if (!text || /^(#|!\[|\[!\[|```|<|---|===|\||[-*]\s)/.test(text)) continue;
    const flat = text.replace(/\s+/g, " ");
    return flat.length > maxChars ? `${flat.slice(0, maxChars).replace(/\s\S*$/, "")}…` : flat;
  }
  return "";
}

async function readSmall(file: string, max = 40_000): Promise<string | null> {
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.size > max) return null;
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

interface PackageInfo {
  name?: unknown;
  description?: unknown;
  scripts?: unknown;
}

function parsePackageJson(text: string | null): PackageInfo | null {
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    return parsed && typeof parsed === "object" ? (parsed as PackageInfo) : null;
  } catch {
    return null;
  }
}

/** The text of the AGENTS.md draft. Only facts found in the folder go in. */
export async function buildProjectInstructions(root: string): Promise<string> {
  const files = await listWorkspaceFiles(root, { maxFiles: 400 });
  const has = (name: string) => files.some((f) => f.toLowerCase() === name.toLowerCase());
  const lines: string[] = [];

  let title = path.basename(path.resolve(root));
  const pkg = parsePackageJson(await readSmall(path.join(root, "package.json")));
  if (pkg && typeof pkg.name === "string" && pkg.name) title = pkg.name;
  lines.push(`# ${title}`, "", "Notes for coding agents. `/init` wrote this draft from the files in this folder. Edit it so it stays true.", "");

  const readmeName = files.find((f) => /^readme(\.md|\.txt)?$/i.test(f));
  const overview = (readmeName ? firstParagraph((await readSmall(path.join(root, readmeName))) ?? "") : "") || (pkg && typeof pkg.description === "string" ? pkg.description : "");
  if (overview) lines.push("## Overview", "", overview, "");

  const commands: string[] = [];
  if (pkg && pkg.scripts && typeof pkg.scripts === "object") {
    const scripts = pkg.scripts as Record<string, unknown>;
    for (const name of SCRIPTS_SHOWN) if (typeof scripts[name] === "string") commands.push(`- \`npm run ${name}\`: ${scripts[name] as string}`);
  }
  if (has("requirements.txt")) commands.push("- Install: `pip install -r requirements.txt`");
  if (has("pyproject.toml")) commands.push("- Python project: see `pyproject.toml`");
  if (has("go.mod")) commands.push("- Go: `go build ./...` and `go test ./...`");
  if (has("Cargo.toml")) commands.push("- Rust: `cargo build` and `cargo test`");
  const entry = ENTRY_POINTS.find((e) => has(e));
  if (entry) commands.push(`- Entry point: \`${entry}\``);
  if (commands.length > 0) lines.push("## Commands", "", ...commands, "");

  const map = await buildRepoMap(root, 2500).catch(() => "");
  if (map) lines.push("## Code map", "", ...map.split("\n").slice(1).map((l) => `- ${l}`), "");
  else {
    const top = [...new Set(files.map((f) => f.split("/")[0]!))].sort().slice(0, 25);
    if (top.length > 0) lines.push("## Layout", "", ...top.map((t) => `- \`${t}\``), "");
  }

  lines.push("## Rules", "", "- Never read or print `.env` files or key files.", "- Read a file before you change it.", "- Change only what the task needs.", "");
  return lines.join("\n");
}

/** What /init says back to the person. Never overwrites an instruction file. */
export async function initCommand(workspaceRoot: string | null): Promise<string> {
  if (!workspaceRoot) return "Open a project folder first (top of the composer), then type /init.";
  if (isTooBroadForMentions(workspaceRoot)) return "This folder is too broad (it is your home folder or holds it). Choose a project folder first.";
  for (const name of EXISTING_NAMES) {
    const found = await fs.lstat(path.join(workspaceRoot, name)).then(() => true, () => false);
    if (found) return `This project already has ${name}. /init does not change it. Edit that file yourself, or delete it and run /init again.`;
  }
  const text = await buildProjectInstructions(workspaceRoot);
  try {
    // "wx": fails if anything is there, a link included, so nothing is overwritten and no link is followed.
    await fs.writeFile(path.join(workspaceRoot, "AGENTS.md"), text, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    return `Could not write AGENTS.md: ${err instanceof Error ? err.message : String(err)}`;
  }
  return `Wrote AGENTS.md (${text.split("\n").length} lines) from the files in this folder. The agent reads it at the start of every task. Open it and edit anything that is not true.`;
}
