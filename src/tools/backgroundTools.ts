import type { Tool, ToolContext } from "../types.js";

/**
 * The two tools that go with run_command's background option. Both are READ level: they can only
 * touch a command that the person already approved when it started, so they ask for nothing new.
 */

export const commandOutputTool: Tool<{ id?: string; wait_ms?: number }, unknown> = {
  name: "command_output",
  description:
    "Read what a background command (started with run_command and background true) has printed since you last looked, and whether it still runs. Give its id. Without an id it lists every background command. wait_ms (up to 10000) waits for new output, for example while a server starts.",
  permission: "READ",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "The id that run_command returned, such as bg1. Leave out to list all." },
      wait_ms: { type: "number", description: "Wait up to this many milliseconds for new output (0 to 10000)." },
    },
  },
  async execute(input, ctx: ToolContext) {
    if (!ctx.background) return { ok: false, output: null, error: "Background commands are not available here." };
    if (!input.id) return { ok: true, output: { commands: ctx.background.list() } };
    const out = await ctx.background.read(input.id, { waitMs: input.wait_ms, maxChars: ctx.maxResultChars ? Math.floor(ctx.maxResultChars / 2) : undefined });
    if (!out) return { ok: false, output: null, error: `There is no background command ${input.id}. Leave out the id to list them.` };
    return { ok: true, output: out };
  },
};

export const stopCommandTool: Tool<{ id: string }, { id: string; stopped: boolean }> = {
  name: "stop_command",
  description: "Stop a background command and everything it started. Give its id.",
  permission: "READ",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "The id that run_command returned, such as bg1." } }, required: ["id"] },
  async execute(input, ctx: ToolContext) {
    if (!ctx.background) return { ok: false, output: null, error: "Background commands are not available here." };
    if (!ctx.background.stop(String(input.id))) return { ok: false, output: null, error: `There is no background command ${input.id}.` };
    return { ok: true, output: { id: String(input.id), stopped: true } };
  },
};
