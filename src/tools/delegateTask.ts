import type { Tool } from "../types.js";

const MAX_TASK_LENGTH = 4000;
const MAX_FINDINGS_CHARS = 5000;

interface Input {
  task: string;
  role?: string;
}

/**
 * Hands a self-contained question to a helper that starts with a fresh
 * context, so a long search does not fill the main conversation. The
 * helper is created by the agent session (ToolContext.runSubagent): it
 * can read and search the workspace and nothing else.
 */
export const delegateTaskTool: Tool<Input, { findings: string; toolCalls: number; truncated: boolean }> = {
  name: "delegate_task",
  description:
    "Give a research question to a helper that starts with a fresh context and can only read and search files. Use it for a broad search whose details you do not need to keep, for example \"find every place that calls parse() and say what each one passes\". The helper sees nothing of this conversation, so write the task in full. It returns its findings as text. Do not use it for a question you can answer with one or two tool calls. Optional role: \"planner\" (returns a step-by-step plan for a change), \"reviewer\" (returns bugs, security problems and missing tests in code), or a role the user defined. A role changes how the helper reports, not what it can do.",
  permission: "READ",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The complete question for the helper, with every file name or detail it needs." },
      role: { type: "string", description: "Optional. The helper's role: planner, reviewer, or one the user defined." },
    },
    required: ["task"],
  },
  async execute(input, ctx) {
    const task = typeof input?.task === "string" ? input.task.trim() : "";
    if (!task) return { ok: false, output: null, error: "task is required: write the complete question for the helper." };
    if (task.length > MAX_TASK_LENGTH) return { ok: false, output: null, error: `task is too long (max ${MAX_TASK_LENGTH} characters).` };
    if (!ctx.runSubagent) return { ok: false, output: null, error: "Helpers are not available in this session." };
    const role = typeof input?.role === "string" && input.role.trim() ? input.role.trim() : undefined;
    const outcome = await ctx.runSubagent(task, role);
    if (!outcome.ok) return { ok: false, output: null, error: outcome.error };
    const truncated = outcome.text.length > MAX_FINDINGS_CHARS;
    return { ok: true, output: { findings: truncated ? outcome.text.slice(0, MAX_FINDINGS_CHARS) : outcome.text, toolCalls: outcome.toolCalls, truncated } };
  },
};

const MAX_PARALLEL = 3;
const MAX_WORK_SUMMARY_CHARS = 5000;

interface TasksInput {
  tasks: { task: string; role?: string }[];
}

/**
 * Runs several read-only research questions at the same time. Each one is a separate helper, as with
 * delegate_task, and counts toward the same per-task limit. They run side by side only because they
 * cannot change anything, so they cannot get in each other's way.
 */
export const delegateTasksTool: Tool<TasksInput, { results: ({ findings: string; toolCalls: number; truncated: boolean } | { error: string })[] }> = {
  name: "delegate_tasks",
  description:
    "Give up to 3 independent research questions to read-only helpers that run at the same time. Same rules as delegate_task: each helper starts with a fresh context, sees nothing of this conversation, and can only read and search files. Use it when you have several separate questions, for example one per area of the code. Each item has a task and an optional role (planner, reviewer, or a role the user defined). The results come back in the same order.",
  permission: "READ",
  inputSchema: {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        description: `The questions, 1 to ${MAX_PARALLEL}.`,
        items: {
          type: "object",
          properties: {
            task: { type: "string", description: "The complete question for this helper." },
            role: { type: "string", description: "Optional role for this helper." },
          },
          required: ["task"],
        },
      },
    },
    required: ["tasks"],
  },
  async execute(input, ctx) {
    const items = Array.isArray(input?.tasks) ? input.tasks : [];
    if (items.length === 0) return { ok: false, output: null, error: "tasks is required: a list of 1 to 3 questions, each with a task." };
    if (items.length > MAX_PARALLEL) return { ok: false, output: null, error: `Too many tasks: the most at one time is ${MAX_PARALLEL}.` };
    if (!ctx.runSubagent) return { ok: false, output: null, error: "Helpers are not available in this session." };
    const run = ctx.runSubagent;
    const results = await Promise.all(
      items.map(async (item) => {
        const task = typeof item?.task === "string" ? item.task.trim() : "";
        if (!task) return { error: "task is required: write the complete question." };
        if (task.length > MAX_TASK_LENGTH) return { error: `task is too long (max ${MAX_TASK_LENGTH} characters).` };
        const role = typeof item.role === "string" && item.role.trim() ? item.role.trim() : undefined;
        const outcome = await run(task, role);
        if (!outcome.ok) return { error: outcome.error };
        const truncated = outcome.text.length > MAX_FINDINGS_CHARS;
        return { findings: truncated ? outcome.text.slice(0, MAX_FINDINGS_CHARS) : outcome.text, toolCalls: outcome.toolCalls, truncated };
      })
    );
    return { ok: true, output: { results } };
  },
};

/**
 * Hands a self-contained piece of work to a helper that may change files. It is a WRITE tool, so the
 * permission mode applies to starting it (plan mode refuses, the default mode asks), and the helper
 * works under the same mode: each of its edits and commands is approved the same way, in the same
 * window. A helper has no helper of its own, no network tool and no memory tool.
 */
export const delegateWorkTool: Tool<Input, { summary: string; toolCalls: number; changedFiles: string[]; truncated: boolean }> = {
  name: "delegate_work",
  description:
    "Give a self-contained piece of work to a helper that can read, search, edit and delete files and run commands, under the same permission rules as you. It starts with a fresh context and sees nothing of this conversation, so write the task in full: the files, what to change, and how to check it. It returns a summary and the list of files it changed. Use it for a change that is clearly separate from what you are doing, for example writing the tests for a new module. Do not use it for a small change you can make yourself. Optional role: planner, reviewer, or a role the user defined.",
  permission: "WRITE",
  inputSchema: {
    type: "object",
    properties: {
      task: { type: "string", description: "The complete job for the helper, with every file name and detail it needs, and how to check that it works." },
      role: { type: "string", description: "Optional. The helper's role." },
    },
    required: ["task"],
  },
  async execute(input, ctx) {
    const task = typeof input?.task === "string" ? input.task.trim() : "";
    if (!task) return { ok: false, output: null, error: "task is required: write the complete job for the helper." };
    if (task.length > MAX_TASK_LENGTH) return { ok: false, output: null, error: `task is too long (max ${MAX_TASK_LENGTH} characters).` };
    if (!ctx.runSubagent) return { ok: false, output: null, error: "Helpers are not available in this session." };
    const role = typeof input?.role === "string" && input.role.trim() ? input.role.trim() : undefined;
    const outcome = await ctx.runSubagent(task, role, { write: true });
    if (!outcome.ok) return { ok: false, output: null, error: outcome.error };
    const truncated = outcome.text.length > MAX_WORK_SUMMARY_CHARS;
    return { ok: true, output: { summary: truncated ? outcome.text.slice(0, MAX_WORK_SUMMARY_CHARS) : outcome.text, toolCalls: outcome.toolCalls, changedFiles: outcome.changedFiles ?? [], truncated } };
  },
};
