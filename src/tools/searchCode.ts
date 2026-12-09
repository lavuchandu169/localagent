import type { Tool, ToolContext } from "../types.js";
import { formatHits, indexFor, searchRefusal } from "../codeSearch.js";

interface Input {
  query: string;
  max_results?: number;
}

/**
 * Finds the parts of the project that match a question in words. Use it when you do not know
 * which file holds something. grep needs the exact text; this ranks by meaning-bearing words.
 */
export const searchCodeTool: Tool<Input, { results: string; files: string[]; indexedFiles: number }> = {
  name: "search_code",
  description:
    "Search the whole project for the code that matches a question or a topic in plain words, for example \"where do we retry a failed payment\". Returns the best matching places as file path, line numbers and the lines. Use this when you do not know which file to open; use grep when you know the exact text. Read the file with read_file before you change it.",
  permission: "READ",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "What you look for, in plain words. Names of functions or concepts work best." },
      max_results: { type: "number", description: "How many places to return (1 to 10, default 6)." },
    },
    required: ["query"],
  },
  async execute(input, ctx: ToolContext) {
    if (typeof input.query !== "string" || input.query.trim() === "") {
      return { ok: false, output: null, error: "search_code needs a query: what to look for, in plain words." };
    }
    const refusal = searchRefusal(ctx.workspaceRoot);
    if (refusal) return { ok: false, output: null, error: refusal };
    const limit = Math.min(10, Math.max(1, Math.floor(Number(input.max_results) || 6)));
    const index = await indexFor(ctx.workspaceRoot);
    const hits = index.search(input.query, limit);
    if (hits.length === 0) {
      return { ok: true, output: { results: "No place in the project matches those words. Try other words, or use grep for exact text.", files: [], indexedFiles: index.fileCount } };
    }
    return { ok: true, output: { results: formatHits(hits), files: hits.map((h) => `${h.path}:${h.startLine}`), indexedFiles: index.fileCount } };
  },
};
