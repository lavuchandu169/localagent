import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";

/**
 * Named roles for helpers. A role is a short brief that is added to a helper's instructions: "planner",
 * "reviewer", or one the person wrote. A role changes what the helper is asked to do and how it reports.
 * It never changes what the helper can do: every helper is read-only whatever its role says.
 *
 * Own roles are Markdown files in the user's folder (~/.localagent/agents), never in the workspace, for
 * the reason custom commands and memory are: the text goes into a model's instructions as trusted text,
 * so a cloned repository must not be able to supply it. The agent's file tools cannot write that folder.
 */

export interface AgentRole {
  name: string;
  description: string;
  /** The brief added to the helper's instructions. */
  brief: string;
  builtin: boolean;
}

export const MAX_ROLE_CHARS = 6000;
const ROLE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const BUILTIN_ROLES: AgentRole[] = [
  {
    name: "planner",
    description: "Reads the code and returns a step-by-step plan for a change",
    builtin: true,
    brief: `Your role is planner. The question describes a change to make. Read the code that the change touches, then reply with a plan: the files to change, in order, and what to change in each; the risks; and how to check that it works. Name real files and functions that you saw. Do not write the code.`,
  },
  {
    name: "reviewer",
    description: "Reads code and reports bugs, security problems and missing tests",
    builtin: true,
    brief: `Your role is reviewer. The question names code or a change to review. Read it and the code around it. Reply with a list of findings. For each finding give: the file and line, how serious it is (bug, security, test gap, or nit), why it is a problem, and a fix. Report only what the code shows, and put the most serious findings first. If you find nothing, say so.`,
  },
];

/** Never throws: a missing folder means no own roles, and a file that cannot be used is skipped with a warning. */
export async function loadAgentRoles(agentsDir: string | undefined): Promise<AgentRole[]> {
  const roles = new Map<string, AgentRole>(BUILTIN_ROLES.map((r) => [r.name, r]));
  if (agentsDir) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(agentsDir, { withFileTypes: true });
    } catch (err: any) {
      if (err?.code !== "ENOENT") console.warn(`[agents] could not list "${agentsDir}": ${err?.message ?? err}`);
      entries = [];
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (!entry.name.endsWith(".md")) continue;
      const name = entry.name.slice(0, -3);
      if (entry.isSymbolicLink() || !entry.isFile()) {
        console.warn(`[agents] skipping "${entry.name}": only regular files are supported`);
        continue;
      }
      if (!ROLE_NAME.test(name)) {
        console.warn(`[agents] skipping "${entry.name}": a role name uses only lower-case letters, digits and hyphens`);
        continue;
      }
      let raw: string;
      try {
        raw = await fs.readFile(path.join(agentsDir, entry.name), "utf8");
      } catch (err: any) {
        console.warn(`[agents] skipping "${entry.name}": ${err?.message ?? err}`);
        continue;
      }
      const brief = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).trim();
      if (!brief) continue;
      if (brief.length > MAX_ROLE_CHARS) {
        console.warn(`[agents] skipping "${entry.name}": longer than ${MAX_ROLE_CHARS} characters`);
        continue;
      }
      const firstLine = brief.split("\n", 1)[0]!.replace(/^#+\s*/, "").trim();
      roles.set(name, { name, description: firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine, brief, builtin: false });
    }
  }
  return [...roles.values()];
}

/** The helper's instructions: the base research instructions, then the role's brief. */
export function roleSystemPrompt(base: string, role: AgentRole, canWrite = false): string {
  const limit = canWrite ? "It does not give you more tools or more permission." : "It does not give you more tools: you can still only read and search files.";
  return `${base}\n\n${role.brief}\n\nThe role above changes how you report. ${limit}`;
}

/** What the model is told when it asks for a role that does not exist. */
export function roleListText(roles: AgentRole[]): string {
  return roles.map((r) => `${r.name} (${r.description})`).join("; ");
}
