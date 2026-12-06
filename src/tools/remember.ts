import type { Tool } from "../types.js";
import { addFact, type MemoryScope } from "../memory.js";

interface Input {
  fact: string;
  scope?: MemoryScope;
}

/**
 * Saves one short note that every later session loads (see memory.ts). The permission level is
 * DANGEROUS, which always asks, in every mode: a page the model read could try to plant a note,
 * and a note is trusted text in every later session. The person sees the exact text first.
 */
export const rememberTool: Tool<Input, { saved: string; scope: MemoryScope; total: number }> = {
  name: "remember",
  description:
    "Save one short note that you will see at the start of every future conversation. Use it only when the user clearly asks you to remember something, or states a lasting preference, " +
    "for example \"always use tabs\" or \"the test command is pnpm test\". One fact per call, in plain words, under 300 characters. Never save a password, key or token. The user approves each note.",
  permission: "DANGEROUS",
  inputSchema: {
    type: "object",
    properties: {
      fact: { type: "string", description: "The note, as one short sentence." },
      scope: { type: "string", enum: ["project", "user"], description: "\"project\" for a fact about this project (the default). \"user\" for a preference that applies to every project." },
    },
    required: ["fact"],
  },
  async execute(input, ctx) {
    if (!ctx.memoryDir) return { ok: false, output: null, error: "Memory is not available in this session." };
    if (typeof input?.fact !== "string") return { ok: false, output: null, error: "fact is required: one short sentence." };
    const scope: MemoryScope = input.scope === "user" ? "user" : "project";
    const result = await addFact(ctx.memoryDir, scope, ctx.hasWorkspace === false ? null : ctx.workspaceRoot, input.fact);
    if (!result.ok) return { ok: false, output: null, error: result.error };
    return { ok: true, output: { saved: input.fact.replace(/\s+/g, " ").trim(), scope: ctx.hasWorkspace === false ? "user" : scope, total: result.facts.length } };
  },
};
