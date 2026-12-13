import { withExtraFolders } from "./extraFolders.js";
import type { Tool } from "./types.js";
import { readFileTool } from "./tools/readFile.js";
import { listDirectoryTool } from "./tools/listDirectory.js";
import { grepTool } from "./tools/grep.js";
import { searchCodeTool } from "./tools/searchCode.js";
import { commandOutputTool, stopCommandTool } from "./tools/backgroundTools.js";
import { editFileTool } from "./tools/editFile.js";
import { deleteFileTool } from "./tools/deleteFile.js";
import { runCommandTool, runCommandBackgroundTool } from "./tools/runCommand.js";
import { fetchUrlTool } from "./tools/fetchUrl.js";
import { webSearchTool } from "./tools/webSearch.js";
import { findFilesTool } from "./tools/findFiles.js";
import { updateTodosTool } from "./tools/updateTodos.js";
import { delegateTaskTool, delegateTasksTool, delegateWorkTool } from "./tools/delegateTask.js";
import { rememberTool } from "./tools/remember.js";

export class ToolRegistry {
  private fixedTools = new Map<string, Tool>();

  /** Correctness audit finding (MCP Medium): extraTools used to be a plain
   * array, snapshotted into this registry once at construction time — an
   * MCP server disconnected or removed AFTER a session started stayed
   * fully callable (and one added later stayed invisible) for the rest of
   * that session's life, since nothing ever told an already-built registry
   * its tool list had changed. A live getter, re-called on every lookup
   * instead of read once, fixes that at the source: whatever owns the
   * closure (main.ts's mcpConnections list, in production) can add or
   * remove tools out from under an already-built registry, and the very
   * next call sees it — agent.ts already re-reads `tools.toSchema()` fresh
   * on every turn (never caches it), so this is the only piece that needed
   * to stop caching too. */
  constructor(
    fixedTools: Tool[],
    private getExtraTools: () => Tool[] = () => []
  ) {
    for (const t of fixedTools) this.fixedTools.set(t.name, t);
  }

  private merged(): Map<string, Tool> {
    const merged = new Map(this.fixedTools);
    for (const t of this.getExtraTools()) merged.set(t.name, t);
    return merged;
  }

  get(name: string): Tool | undefined {
    return this.fixedTools.get(name) ?? this.getExtraTools().find((t) => t.name === name);
  }

  availableTools(): Tool[] {
    return [...this.merged().values()];
  }

  toSchema() {
    return this.availableTools().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }
}

export function defaultToolRegistry(
  getExtraTools: () => Tool[] = () => [],
  /** taskList adds update_todos, delegate adds delegate_task and webSearch adds web_search, codeSearch adds search_code. All of these are off by default: an extra always-available tool misleads small local models (see the load_skill note below), so callers turn them on only for a capable model. */
  options: { background?: boolean; taskList?: boolean; delegate?: boolean; webSearch?: boolean; memory?: boolean; codeSearch?: boolean; extraFolders?: () => string[] } = {}
): ToolRegistry {
  // Deliberately NOT registered here: a "load_skill" tool. Live-tested
  // regression (see toolRegistry.test.ts and tools/loadSkill.ts) — a 3B
  // model offered "load_skill" as an always-available real option
  // called it proactively on an ordinary task, then parroted its
  // fallback message back as its whole answer instead of addressing the
  // task. A model only ever encounters the name "load_skill" now via
  // agent.ts's own dispatch-level fallback (its "unknown tool" branch),
  // never as a listed, choosable tool.
  const getFolders = options.extraFolders;
  const reads = [readFileTool, listDirectoryTool, findFilesTool, grepTool].map((t) => (getFolders ? withExtraFolders(t, getFolders) : t));
  return new ToolRegistry(
    [...reads, editFileTool, deleteFileTool, options.background ? runCommandBackgroundTool : runCommandTool, fetchUrlTool, ...(options.background ? [commandOutputTool, stopCommandTool] : []), ...(options.taskList ? [updateTodosTool] : []), ...(options.delegate ? [delegateTaskTool, delegateTasksTool, delegateWorkTool] : []), ...(options.webSearch ? [webSearchTool] : []), ...(options.memory ? [rememberTool] : []), ...(options.codeSearch ? [searchCodeTool] : [])],
    getExtraTools
  );
}

/** The tools a helper that may change files gets: read, search, edit, delete and run a command. No network, no memory, no MCP tools, and no helpers of its own. */
export function workerToolRegistry(): ToolRegistry {
  return new ToolRegistry([readFileTool, listDirectoryTool, findFilesTool, grepTool, searchCodeTool, editFileTool, deleteFileTool, runCommandTool]);
}

/** The tools a delegated helper gets: reading and searching the workspace, nothing that changes it, runs a command, uses the network, or delegates again. */
export function readOnlyToolRegistry(): ToolRegistry {
  return new ToolRegistry([readFileTool, listDirectoryTool, findFilesTool, grepTool, searchCodeTool]);
}
