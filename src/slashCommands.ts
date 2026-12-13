import { promises as fs } from "node:fs";
import path from "node:path";
import { initCommand } from "./initCommand.js";
import { reviewTask } from "./reviewCommand.js";
import { commitTask } from "./commitCommand.js";
import { worktreeCommand } from "./worktreeCommand.js";
import { looksLikeFilePath, parseRangeMention } from "./mentions.js";
import { importSkillCommand } from "./skillImport.js";
import { foldersCommand } from "./extraFolders.js";
import { addFact, formatMemoryList, loadMemory, removeFactByNumber } from "./memory.js";

/**
 * Slash commands: a task that starts with "/name" is handled before it
 * reaches the model. Built-in commands act on the session. A custom
 * command is a Markdown file whose text becomes the task, with
 * $ARGUMENTS replaced by whatever followed the name.
 *
 * Custom commands are read from the user's own folder
 * (~/.localagent/commands), never from the workspace: the expanded text
 * is sent as the user's request, so a cloned repository must not be
 * able to supply it.
 */
const COMMAND_NAME = /^[a-z0-9][a-z0-9-]*$/;
const MAX_TEMPLATE_CHARS = 20_000;
/** `overridable`: a command of the same name in the user's own commands folder takes over. Set for commands that were not built in when users may already have written their own. */
const BUILTIN_COMMANDS: { name: string; description: string; overridable?: boolean }[] = [
  { name: "compact", description: "Summarise the older part of this conversation to free up context" },
  { name: "help", description: "List the available commands" },
  { name: "edit", description: "Change part of a file: /edit src/app.ts:10-30 make this async. Lines are optional" },
  { name: "import-skill", description: "Bring in a skill from another agent (such as an OpenClaw skill folder): /import-skill ~/.openclaw/skills/weather" },
  { name: "worktree", description: "Make a second working folder on its own branch, for a parallel task in another tab: /worktree <name>, or /worktree to list them" },
  { name: "folders", description: "Let the agent read folders outside the workspace (read only): /folders add /path, /folders remove /path" },
  { name: "init", description: "Write a first AGENTS.md for this project (README summary, commands, code map). Never overwrites an existing one" },
  { name: "commit", description: "Write a commit message for the uncommitted changes and commit them (you approve the commands): /commit, or /commit with a hint. Your own commit.md command replaces it", overridable: true },
  { name: "review", description: "Review the uncommitted changes in this project: /review, or /review security to focus on one thing. Your own review.md command replaces it", overridable: true },
  { name: "memory", description: "Show what is saved in memory" },
  { name: "remember", description: "Save a note for every later conversation (--user for a note about you, in every project)" },
  { name: "forget", description: "Remove a saved note by its number (see /memory)" },
];

export interface CustomCommand {
  name: string;
  description: string;
  template: string;
}

export type SlashResolution =
  | { kind: "task"; task: string; /** Set when the task came from a custom command. */ command?: string; /** Set by /commit: what the app needs to write the message and commit by itself, so any model works. */ commit?: { files: string[]; messageRequest: { system: string; user: string } } }
  | { kind: "compact" }
  | { kind: "message"; text: string };

/**
 * Returns null unless the text starts with "/name" followed by a space
 * or the end. "/Users/me/a.ts is broken" is a path, not a command.
 */
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || !COMMAND_NAME.test(match[1]!)) return null;
  return { name: match[1]!, args: (match[2] ?? "").trim() };
}

/** "/edit src/a.ts:10-30 make this async": the target (a file, with lines if given) and what to do. Null when either is missing. */
export function editCommandParts(args: string): { target: string; instruction: string } | null {
  const match = /^(\S+)\s+([\s\S]+)$/.exec(args.trim());
  if (!match) return null;
  const target = match[1]!;
  const file = parseRangeMention(target)?.path ?? target;
  if (!looksLikeFilePath(file) || file.endsWith("/")) return null;
  return { target, instruction: match[2]!.trim() };
}

const EDIT_USAGE = "Type /edit, a file, and what to change, for example: `/edit src/app.ts:10-30 make this function async`. The lines are optional. Add them to limit the change to those lines.";

/** The task that /edit gives the agent. The file or lines are attached to the message as text by the "@" mention step. */
export function editTask(parts: { target: string; instruction: string }): string {
  const range = parseRangeMention(parts.target);
  const where = range ? `lines ${range.start} to ${range.end} of ${range.path}` : parts.target;
  return [
    `Change ${where} as follows: ${parts.instruction}`,
    "",
    range
      ? "The attached text shows those lines, each with its line number. Change those lines and only what must change with them."
      : "The file is attached. Change only what the request needs.",
    "Use edit_file with old_string and new_string for each change, so the rest of the file stays as it is. Do not change any other file. Do not reformat or rename anything that the request does not ask for.",
    "When you are done, say in one or two lines what you changed.",
  ].join("\n");
}

export function expandCommand(template: string, args: string): string {
  if (template.includes("$ARGUMENTS")) return template.split("$ARGUMENTS").join(args);
  return args ? `${template}\n\n${args}` : template;
}

/** Never throws: a missing folder means no commands, and a file that cannot be used is skipped with a warning. */
export async function loadCustomCommands(commandsDir: string | undefined): Promise<CustomCommand[]> {
  if (!commandsDir) return [];
  let entries;
  try {
    entries = await fs.readdir(commandsDir, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code !== "ENOENT") console.warn(`[commands] could not list "${commandsDir}": ${err?.message ?? err}`);
    return [];
  }
  const commands: CustomCommand[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.name.endsWith(".md")) continue;
    const name = entry.name.slice(0, -3);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      console.warn(`[commands] skipping "${entry.name}": only regular files are supported`);
      continue;
    }
    if (!COMMAND_NAME.test(name)) {
      console.warn(`[commands] skipping "${entry.name}": a command name uses only lower-case letters, digits and hyphens`);
      continue;
    }
    if (BUILTIN_COMMANDS.some((b) => b.name === name && !b.overridable)) {
      console.warn(`[commands] skipping "${entry.name}": /${name} is a built-in command`);
      continue;
    }
    let raw: string;
    try {
      raw = await fs.readFile(path.join(commandsDir, entry.name), "utf8");
    } catch (err: any) {
      console.warn(`[commands] skipping "${entry.name}": ${err?.message ?? err}`);
      continue;
    }
    const template = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).trim();
    if (!template) continue;
    if (template.length > MAX_TEMPLATE_CHARS) {
      console.warn(`[commands] skipping "${entry.name}": longer than ${MAX_TEMPLATE_CHARS} characters`);
      continue;
    }
    const firstLine = template.split("\n", 1)[0]!.replace(/^#+\s*/, "").trim();
    commands.push({ name, description: firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine, template });
  }
  return commands;
}

function helpText(custom: CustomCommand[], commandsDir: string | undefined): string {
  // Written as Markdown lists: the app renders this text as Markdown, where plain line breaks would run together.
  const lines = ["Built-in commands:", "", ...BUILTIN_COMMANDS.filter((b) => !custom.some((c) => c.name === b.name)).map((c) => `- \`/${c.name}\`: ${c.description}`)];
  if (custom.length > 0) lines.push("", "Your commands:", "", ...custom.map((c) => `- \`/${c.name}\`: ${c.description}`));
  if (commandsDir) {
    lines.push("", `To add a command, put a Markdown file in \`${commandsDir}\`. The file name is the command name. \`$ARGUMENTS\` in the text is replaced by what you type after the name.`);
  }
  return lines.join("\n");
}

/** Where saved memory lives, and which project it is for. workspaceRoot is null when the person chose no folder. */
export interface MemoryContext {
  dir: string;
  workspaceRoot: string | null;
}

/** /memory, /remember and /forget. The person types these, so no approval is asked: they are the person's own words. */
async function memoryCommand(name: "memory" | "remember" | "forget", args: string, memory: MemoryContext | undefined): Promise<string> {
  if (!memory) return "Memory is not available here.";
  if (name === "memory") return formatMemoryList(await loadMemory(memory.dir, memory.workspaceRoot));
  if (name === "remember") {
    const forUser = /^--user\s+/.test(args);
    const fact = forUser ? args.replace(/^--user\s+/, "") : args;
    if (!fact.trim()) return "Type /remember and a note, for example: `/remember the test command is pnpm test`. Add `--user` for a note about you that applies to every project.";
    const result = await addFact(memory.dir, forUser ? "user" : "project", memory.workspaceRoot, fact);
    return result.ok ? `Saved. I will remember this in later conversations${forUser || memory.workspaceRoot === null ? "" : " in this project"}. Type \`/memory\` to see all notes.` : result.error;
  }
  const number = Number(args.trim());
  if (!args.trim() || !Number.isInteger(number)) return "Type /forget and the number of a note. Type `/memory` to see the numbers.";
  const result = await removeFactByNumber(memory.dir, memory.workspaceRoot, number);
  return result.ok ? `Removed: ${result.removed}` : result.error;
}

/** Decides what a typed task means. Text that is not a command comes back unchanged. */
export async function resolveSlashCommand(text: string, commandsDir: string | undefined, memory?: MemoryContext, workspaceRoot: string | null = null, extraFoldersFile?: string): Promise<SlashResolution> {
  const parsed = parseSlashCommand(text);
  if (!parsed) return { kind: "task", task: text };
  if (parsed.name === "compact") return { kind: "compact" };
  if (parsed.name === "import-skill") return { kind: "message", text: await importSkillCommand(parsed.args, workspaceRoot) };
  if (parsed.name === "init") return { kind: "message", text: await initCommand(workspaceRoot) };
  if (parsed.name === "worktree") return { kind: "message", text: await worktreeCommand(parsed.args, workspaceRoot) };
  if (parsed.name === "folders") return { kind: "message", text: await foldersCommand(parsed.args, workspaceRoot, extraFoldersFile) };
  if (parsed.name === "edit") {
    const parts = editCommandParts(parsed.args);
    return parts ? { kind: "task", task: editTask(parts), command: "edit" } : { kind: "message", text: EDIT_USAGE };
  }
  if (parsed.name === "memory" || parsed.name === "remember" || parsed.name === "forget") return { kind: "message", text: await memoryCommand(parsed.name, parsed.args, memory) };
  const custom = await loadCustomCommands(commandsDir);
  if (parsed.name === "help") return { kind: "message", text: helpText(custom, commandsDir) };
  // A command of the same name in the user's own folder wins over the built-in one.
  if (parsed.name === "review" && !custom.some((c) => c.name === "review")) {
    const review = await reviewTask(workspaceRoot, parsed.args);
    return review.ok ? { kind: "task", task: review.task, command: "review" } : { kind: "message", text: review.message };
  }
  if (parsed.name === "commit" && !custom.some((c) => c.name === "commit")) {
    const commit = await commitTask(workspaceRoot, parsed.args);
    return commit.ok ? { kind: "task", task: commit.task, command: "commit", commit: { files: commit.files, messageRequest: commit.messageRequest } } : { kind: "message", text: commit.message };
  }
  const command = custom.find((c) => c.name === parsed.name);
  if (!command) return { kind: "message", text: `There is no command /${parsed.name}. Type /help to see the available commands.` };
  return { kind: "task", task: expandCommand(command.template, parsed.args), command: command.name };
}
