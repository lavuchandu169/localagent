import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProtectedPath } from "./protected.js";
import { parseSkillFrontmatter, PROJECT_INSTRUCTIONS_ID } from "./skillLoader.js";

/**
 * /import-skill: brings a skill written for another agent (an OpenClaw or ClawHub skill is a folder
 * with a SKILL.md) into this project's .localagent/skills. The person types the path, sees what would
 * be saved, and confirms with --yes. Nothing is fetched from the network and nothing is run. Only text
 * files are copied. A saved skill is still "user" sourced, so the agent asks for approval each time it
 * loads one.
 */

const MAX_SKILL_CHARS = 200_000;
const MAX_REFERENCE_CHARS = 100_000;
const MAX_REFERENCE_FILES = 20;
const TEXT_EXTENSION = /\.(md|txt)$/i;

export interface ForeignSkill {
  name: string;
  description: string;
  /** Every other top-level field of the frontmatter, as written. */
  fields: Record<string, string>;
  body: string;
}

/** Reads the frontmatter of a SKILL.md written for another agent. Unlike ours it needs only name and description, and it allows lists and nested values (which are kept as raw text). */
export function parseForeignSkill(raw: string, fallbackName?: string): { ok: true; skill: ForeignSkill } | { ok: false; error: string } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { ok: false, error: "the file has no --- frontmatter block at its start." };
  const lines = match[1]!.split(/\r?\n/);
  const fields: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]!); // a top-level "key: value"
    if (!m) continue;
    // Indented lines under a key belong to it: a folded text, or a block such as the metadata mapping.
    const continuation: string[] = [];
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
      const next = lines[++i]!.trim();
      if (next) continuation.push(next);
    }
    let value = m[2]!.trim();
    value = /^[>|][+-]?$/.test(value) || value === "" ? continuation.join(" ") : continuation.length > 0 ? `${value} ${continuation.join(" ")}` : value;
    fields[m[1]!] = value.replace(/^(["'])([\s\S]*)\1$/, "$2");
  }
  const { name: listedName, description, ...rest } = fields;
  // OpenClaw takes the name from the folder when the file has none.
  const name = listedName || fallbackName;
  if (!name) return { ok: false, error: "the frontmatter has no name, and the folder name is not usable." };
  if (!description) return { ok: false, error: "the frontmatter has no description." };
  return { ok: true, skill: { name, description, fields: rest, body: match[2]!.trim() } };
}

/** A folder name for the skill: lower-case letters, digits and hyphens. Null when nothing usable is left, or the name is reserved. */
export function skillIdFor(name: string): string | null {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return id === "" || id === PROJECT_INSTRUCTIONS_ID ? null : id;
}

/** The words that offer the skill: its own triggers if it lists some, else its name. A trigger under 3 characters is left out. */
export function triggersFor(skill: ForeignSkill): string[] {
  const listed = /^\[([\s\S]*)\]$/.exec(skill.fields.triggers ?? "");
  const candidates = listed
    ? listed[1]!.split(",").map((t) => t.trim().replace(/^["']|["']$/g, ""))
    : [skill.name, skill.name.replace(/[-_]+/g, " ")];
  return [...new Set(candidates.map((t) => t.toLowerCase().trim()).filter((t) => t.length >= 3 && !t.includes(",")))];
}

/** The values of a list such as "bins": ["curl", "jq"] inside the metadata text. */
function listIn(metadata: string, key: string): string[] {
  const m = new RegExp(`["']?${key}["']?\\s*:\\s*\\[([^\\]]*)\\]`).exec(metadata);
  return m ? m[1]!.split(",").map((t) => t.trim().replace(/^["']|["']$/g, "")).filter(Boolean) : [];
};

/** Things in a skill's text that deserve a second look. The skill only gives the model text, and a command still asks for approval, but the person should read it. */
export function riskNotes(skill: ForeignSkill): string[] {
  const notes: string[] = [];
  const text = skill.body;
  if (/ignore (all |any )?(the )?(previous|prior|above) (instructions|rules)/i.test(text)) notes.push("it tells the model to ignore earlier instructions");
  if (/curl[^\n|]*\|\s*(ba|z)?sh|wget[^\n|]*\|\s*(ba|z)?sh/i.test(text)) notes.push("it pipes a download into a shell");
  if (/\bsudo\b|\brm\s+-rf\b|\bchmod\s+[0-7]*7[0-7]*\b/.test(text)) notes.push("it uses sudo, rm -rf or a wide chmod");
  if (/base64\s+(-d|--decode)|\beval\s*\(|\beval\s+"/i.test(text)) notes.push("it decodes or evaluates hidden text");
  if (/[\u200b-\u200f\u2060\ufeff]/.test(text)) notes.push("it holds invisible characters");
  const metadata = skill.fields.metadata ?? "";
  const bins = [...listIn(metadata, "bins"), ...listIn(metadata, "anyBins")];
  const env = listIn(metadata, "env");
  if (bins.length > 0 || env.length > 0) notes.push(`it expects ${[bins.length > 0 ? `the programs ${bins.join(", ")}` : "", env.length > 0 ? `the environment values ${env.join(", ")}` : ""].filter(Boolean).join(" and ")}, which are not checked here`);
  else if (/requires|install/i.test(metadata)) notes.push("it lists requirements in its metadata, which are not checked here");
  if (/command-dispatch/.test(Object.keys(skill.fields).join(" ")) && /tool/i.test(skill.fields["command-dispatch"] ?? "")) notes.push("it is built to run an OpenClaw tool directly (command-dispatch), which does not work here");
  if (/^true$/i.test(skill.fields["disable-model-invocation"] ?? "")) notes.push("its author kept it out of the model's own prompt; here it is offered when a task contains a trigger word");
  return notes;
}

export interface ImportPlan {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  body: string;
  /** Text files that sit next to SKILL.md, by path from the skill folder. */
  files: { rel: string; content: string }[];
  /** Files that are not copied, by path from the skill folder. */
  notCopied: string[];
  notes: string[];
  sourceDir: string;
}

function expandHome(p: string): string {
  return p === "~" ? os.homedir() : p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

async function collectFiles(dir: string, rel: string, depth: number, out: { files: ImportPlan["files"]; notCopied: string[] }): Promise<void> {
  const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (childRel === "SKILL.md") continue;
    if (entry.isSymbolicLink()) {
      out.notCopied.push(`${childRel} (a link)`);
    } else if (entry.isDirectory()) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (depth < 2) await collectFiles(dir, childRel, depth + 1, out);
      else out.notCopied.push(`${childRel}/ (too deep)`);
    } else if (entry.isFile()) {
      if (!TEXT_EXTENSION.test(entry.name) || isProtectedPath(childRel)) {
        out.notCopied.push(childRel);
        continue;
      }
      const content = await fs.readFile(path.join(dir, childRel), "utf8");
      if (out.files.length >= MAX_REFERENCE_FILES || content.length > MAX_REFERENCE_CHARS || content.includes("\0")) out.notCopied.push(`${childRel} (too many or too large)`);
      else out.files.push({ rel: childRel, content });
    }
  }
}

/** The folders below this one (up to 3 levels) that hold a SKILL.md, by path from this folder. */
async function findSkillFolders(dir: string, rel = "", depth = 0): Promise<string[]> {
  const found: string[] = [];
  const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (await fs.lstat(path.join(dir, childRel, "SKILL.md")).then((st) => st.isFile(), () => false)) found.push(childRel);
    else if (depth < 2) found.push(...(await findSkillFolders(dir, childRel, depth + 1)));
  }
  return found;
}

/** Reads a skill folder (or its SKILL.md) and works out what would be saved. Writes nothing. */
export async function planImport(source: string): Promise<{ ok: true; plan: ImportPlan } | { ok: false; error: string }> {
  const given = path.resolve(expandHome(source));
  if (isProtectedPath(given.replace(/\\/g, "/"))) return { ok: false, error: "that path is protected (keys, secrets, .env, .git)." };
  let dir = given;
  try {
    const st = await fs.lstat(given);
    if (st.isSymbolicLink()) return { ok: false, error: "that path is a link. Give the real folder." };
    if (st.isFile()) {
      if (path.basename(given) !== "SKILL.md") return { ok: false, error: "give a skill folder, or its SKILL.md file." };
      dir = path.dirname(given);
    } else if (!st.isDirectory()) {
      return { ok: false, error: "that path is not a folder or a file." };
    }
  } catch {
    return { ok: false, error: "that path does not exist." };
  }
  const skillFile = path.join(dir, "SKILL.md");
  let raw: string;
  try {
    const st = await fs.lstat(skillFile);
    if (!st.isFile()) return { ok: false, error: "SKILL.md is not a regular file." };
    if (st.size > MAX_SKILL_CHARS) return { ok: false, error: `SKILL.md is longer than ${MAX_SKILL_CHARS.toLocaleString("en-US")} characters.` };
    raw = await fs.readFile(skillFile, "utf8");
  } catch {
    const inside = await findSkillFolders(dir);
    return { ok: false, error: inside.length > 0 ? `the folder has no SKILL.md, but it holds ${inside.length} skill${inside.length === 1 ? "" : "s"}: ${inside.slice(0, 10).join(", ")}${inside.length > 10 ? ", ..." : ""}. Give the path of one of them.` : "the folder has no SKILL.md." };
  }
  const parsed = parseForeignSkill(raw, path.basename(dir));
  if (!parsed.ok) return { ok: false, error: `SKILL.md: ${parsed.error}` };
  const skill = parsed.skill;
  const id = skillIdFor(skill.name);
  if (!id) return { ok: false, error: `the name "${skill.name}" cannot make a folder name (use letters and digits; "${PROJECT_INSTRUCTIONS_ID}" is reserved).` };
  // OpenClaw writes {baseDir} for the skill's own folder. Here that folder is in the project.
  skill.body = skill.body.split("{baseDir}").join(`.localagent/skills/${id}`);
  const triggers = triggersFor(skill);
  if (triggers.length === 0) return { ok: false, error: "the skill gives no trigger word of 3 characters or more, and its name is too short to use as one." };
  const collected = { files: [] as ImportPlan["files"], notCopied: [] as string[] };
  await collectFiles(dir, "", 0, collected);
  return {
    ok: true,
    plan: { id, name: skill.name, description: skill.description.replace(/\s+/g, " "), triggers, body: skill.body, files: collected.files, notCopied: collected.notCopied, notes: riskNotes(skill), sourceDir: dir },
  };
}

/** The SKILL.md text that localagent reads. */
export function buildSkillFile(plan: ImportPlan): string {
  return `---\nname: ${plan.name.replace(/\s+/g, " ")}\ndescription: ${plan.description}\ntriggers: [${plan.triggers.join(", ")}]\n---\n\n${plan.body}\n`;
}

export function previewText(plan: ImportPlan, command: string): string {
  const preview = plan.body.split("\n").slice(0, 12).join("\n");
  const lines = [
    `**Skill to import: ${plan.name}** (folder \`${plan.id}\`)`,
    "",
    `- Description: ${plan.description}`,
    `- Offered when a task contains: ${plan.triggers.map((t) => `\`${t}\``).join(", ")}`,
    `- Will be saved in: \`.localagent/skills/${plan.id}/\``,
    `- Files: SKILL.md (${plan.body.length.toLocaleString("en-US")} characters)${plan.files.map((f) => `, ${f.rel}`).join("")}`,
  ];
  if (plan.notCopied.length > 0) lines.push(`- Not copied (only .md and .txt files are copied): ${plan.notCopied.slice(0, 10).join(", ")}${plan.notCopied.length > 10 ? `, and ${plan.notCopied.length - 10} more` : ""}`);
  lines.push("", "This skill was written for another agent. It may name tools that localagent does not have. The model reads its text when a task matches, and you approve each time it is loaded.");
  if (plan.notes.length > 0) lines.push("", `**Look at this before you save it:** ${plan.notes.join("; ")}.`);
  lines.push("", "The first lines of the skill:", "", "```", preview, "```", "", `Nothing is saved yet. To save it, type: \`${command} --yes\``);
  return lines.join("\n");
}

/** Saves the skill into the workspace. Refuses to replace a skill that is there, unless `force` is set. */
export async function applyImport(plan: ImportPlan, workspaceRoot: string, force: boolean): Promise<{ ok: true; dir: string } | { ok: false; error: string }> {
  const localagent = path.join(workspaceRoot, ".localagent");
  const skills = path.join(localagent, "skills");
  // A link in the way could send the write outside the workspace.
  for (const p of [localagent, skills]) {
    const st = await fs.lstat(p).catch(() => null);
    if (st && !st.isDirectory()) return { ok: false, error: `${path.relative(workspaceRoot, p)} is a link or a file. Remove it first.` };
  }
  const dest = path.join(skills, plan.id);
  if (await fs.lstat(dest).then(() => true, () => false)) {
    if (!force) return { ok: false, error: `a skill named ${plan.id} is already saved in this project. Add --force to replace it.` };
    await fs.rm(dest, { recursive: true, force: true });
  }
  try {
    await fs.mkdir(dest, { recursive: true });
    const text = buildSkillFile(plan);
    await fs.writeFile(path.join(dest, "SKILL.md"), text, "utf8");
    for (const f of plan.files) {
      const target = path.join(dest, ...f.rel.split("/"));
      if (path.relative(dest, target).startsWith("..")) continue;
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, f.content, "utf8");
    }
    // The skill must load the way localagent reads it. If not, nothing stays behind.
    const check = parseSkillFrontmatter(await fs.readFile(path.join(dest, "SKILL.md"), "utf8"));
    if (!check.ok) {
      await fs.rm(dest, { recursive: true, force: true });
      return { ok: false, error: `the converted skill does not load (${check.error}).` };
    }
  } catch (err) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: `could not save the skill: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, dir: dest };
}

/** The text of /import-skill: a preview, or the result of saving. */
export async function importSkillCommand(args: string, workspaceRoot: string | null): Promise<string> {
  const tokens = [...args.matchAll(/"([^"]+)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  const flags = tokens.filter((t) => t.startsWith("--"));
  const source = tokens.find((t) => !t.startsWith("--"));
  const usage = "Type /import-skill and the path of a skill folder, for example: `/import-skill ~/.openclaw/skills/weather`. You see what would be saved first, then confirm with `--yes`.";
  if (!source) return usage;
  if (!workspaceRoot) return "Choose a workspace folder first. A skill is saved in the project, in `.localagent/skills`.";
  const planned = await planImport(source);
  if (!planned.ok) return `Could not import: ${planned.error}`;
  const command = `/import-skill ${source.includes(" ") ? `"${source}"` : source}`;
  if (!flags.includes("--yes")) return previewText(planned.plan, command);
  const saved = await applyImport(planned.plan, workspaceRoot, flags.includes("--force"));
  return saved.ok
    ? `Saved the skill **${planned.plan.name}** in \`.localagent/skills/${planned.plan.id}/\`. It is offered when a task contains ${planned.plan.triggers.map((t) => `\`${t}\``).join(" or ")}, and you approve each time it is loaded.`
    : `Could not import: ${saved.error}`;
}
