import { BIG_TASK_FILES } from "./taskSteps.js";

// Curated GGUF models for the embedded runtime (Section 22/23). Curated
// rather than an arbitrary HF path so quantization and tool-call-format
// compatibility are known-good. Resolved/downloaded via node-llama-cpp's
// resolveModelFile(), cached in its default global models directory
// (~/.node-llama-cpp/models) so repeat runs don't re-download.

export type ModelCategory = "coding" | "chat" | "reasoning";

export type EmbeddedModelId =
  | "qwen-coder-0.5b"
  | "qwen-coder-1.5b"
  | "qwen-coder-3b"
  | "qwen-coder-7b"
  | "qwen-coder-14b"
  | "qwen-coder-32b"
  | "qwen-3b"
  | "llama-3.2-3b"
  | "phi-3.5-mini"
  | "mistral-7b"
  | "llama-3.1-8b"
  | "mistral-nemo-12b"
  | "qwen-14b"
  | "deepseek-r1-distill-qwen-14b"
  | "deepseek-r1-distill-llama-8b"
  | "qwen-32b";

export interface EmbeddedModelInfo {
  uri: string;
  /** The model's real name — always shown as-is in the UI, never behind a generic "small/medium/large" label. */
  name: string;
  quant: string;
  category: ModelCategory;
  /** Plain-language speed/memory/quality note shown alongside the name. */
  sizeNote: string;
}

export const EMBEDDED_MODELS: Record<EmbeddedModelId, EmbeddedModelInfo> = {
  "qwen-coder-0.5b": {
    uri: "hf:Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 0.5B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "~0.5GB download, smallest and fastest — only for very basic tasks on constrained hardware",
  },
  "qwen-coder-1.5b": {
    uri: "hf:Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 1.5B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "~1GB download, fastest, lowest memory — frequently makes wrong edits, best for questions only",
  },
  "qwen-coder-3b": {
    uri: "hf:Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 3B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "~2GB download, good speed and quality — default — can be unreliable on complex, multi-file changes",
  },
  "qwen-coder-7b": {
    uri: "hf:Qwen/Qwen2.5-Coder-7B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 7B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "best quality, needs a capable machine",
  },
  "qwen-coder-14b": {
    uri: "hf:bartowski/Qwen2.5-Coder-14B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 14B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "~9GB download, strong coding-specific quality, needs a capable machine",
  },
  "qwen-coder-32b": {
    uri: "hf:bartowski/Qwen2.5-Coder-32B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5-Coder 32B Instruct",
    quant: "Q4_K_M",
    category: "coding",
    sizeNote: "~20GB download, best local coding option — needs a powerful machine",
  },
  "qwen-3b": {
    uri: "hf:bartowski/Qwen2.5-3B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5 3B Instruct",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "fast, general-purpose",
  },
  "llama-3.2-3b": {
    uri: "hf:bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M",
    name: "Llama 3.2 3B Instruct",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "fast, general-purpose",
  },
  "phi-3.5-mini": {
    uri: "hf:bartowski/Phi-3.5-mini-instruct-GGUF:Q4_K_M",
    name: "Phi-3.5 Mini Instruct",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "compact, strong reasoning for its size",
  },
  "mistral-7b": {
    uri: "hf:bartowski/Mistral-7B-Instruct-v0.3-GGUF:Q4_K_M",
    name: "Mistral 7B Instruct v0.3",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "best quality, needs a capable machine",
  },
  "llama-3.1-8b": {
    uri: "hf:bartowski/Meta-Llama-3.1-8B-Instruct-GGUF:Q4_K_M",
    name: "Llama 3.1 8B Instruct",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "~5GB download, step up from 3.2 3B, more capable general chat",
  },
  "mistral-nemo-12b": {
    uri: "hf:bartowski/Mistral-Nemo-Instruct-2407-GGUF:Q4_K_M",
    name: "Mistral Nemo 12B Instruct",
    quant: "Q4_K_M",
    category: "chat",
    sizeNote: "~7.5GB download, larger Mistral option, strong multilingual chat",
  },
  "qwen-14b": {
    uri: "hf:bartowski/Qwen2.5-14B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5 14B Instruct",
    quant: "Q4_K_M",
    category: "reasoning",
    sizeNote: "~9GB download, strong general reasoning",
  },
  "deepseek-r1-distill-qwen-14b": {
    uri: "hf:bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q4_K_M",
    name: "DeepSeek-R1-Distill-Qwen 14B",
    quant: "Q4_K_M",
    category: "reasoning",
    sizeNote: "~9GB download, reasoning-distilled — best for research/analysis",
  },
  "deepseek-r1-distill-llama-8b": {
    uri: "hf:bartowski/DeepSeek-R1-Distill-Llama-8B-GGUF:Q4_K_M",
    name: "DeepSeek-R1-Distill-Llama 8B",
    quant: "Q4_K_M",
    category: "reasoning",
    sizeNote: "~5GB download, reasoning-distilled, fits more hardware than the 14B option",
  },
  "qwen-32b": {
    uri: "hf:bartowski/Qwen2.5-32B-Instruct-GGUF:Q4_K_M",
    name: "Qwen2.5 32B Instruct",
    quant: "Q4_K_M",
    category: "reasoning",
    sizeNote: "~20GB download, most capable local option — needs a powerful machine",
  },
};

/**
 * The model that is used when nothing else chooses one: the CLI with no
 * --model, and a new tab before the app has looked at the hardware.
 * This was the 1.5B model. In tests with the real models, the 1.5B
 * model failed a plain bug fix (it broke the test file), and the 3B
 * model did the bug fix, a file search, a count and a project-rules
 * task correctly. The 3B model is about 2 GB, the 1.5B about 1 GB.
 */
export const DEFAULT_EMBEDDED_MODEL: EmbeddedModelId = "qwen-coder-3b";

/**
 * The embedded models that are too small for dependable file edits.
 * Tested live: the 1.5B model, asked to fix a bug that a failing test
 * showed, changed the test file and broke it, with the source file in
 * front of it. The 7B model fixed the bug.
 */
const TOO_SMALL_FOR_EDITS: ReadonlySet<string> = new Set<EmbeddedModelId>(["qwen-coder-0.5b", "qwen-coder-1.5b"]);

/** A warning for a task that changes files with a model that is too small for that, or null. */
export function smallModelEditWarning(model: string): string | null {
  if (!TOO_SMALL_FOR_EDITS.has(model) || !isEmbeddedModelId(model)) return null;
  return `${EMBEDDED_MODELS[model].name} is a very small model and frequently makes wrong edits. Examine each change before you accept it. For work that changes files, a larger model gives better results.`;
}

/** The embedded models that often skip some files of a task that names many. */
const SMALL_FOR_BIG_TASKS: ReadonlySet<string> = new Set<EmbeddedModelId>(["qwen-coder-0.5b", "qwen-coder-1.5b", "qwen-coder-3b"]);

/**
 * A note for a task that names many files with a small model, or null. Tested live: the 3B model read
 * five files, changed two, and rewrote two of them with almost nothing. A larger model, or a smaller
 * task, is more reliable.
 */
export function bigTaskNote(model: string, fileCount: number): string | null {
  if (fileCount < BIG_TASK_FILES || !SMALL_FOR_BIG_TASKS.has(model) || !isEmbeddedModelId(model)) return null;
  return `This task names ${fileCount} files. ${EMBEDDED_MODELS[model].name} is a small model, and a small model often skips some files in a task this big. Check each change. A larger model, or one or two files at a time, gives better results.`;
}

export function isEmbeddedModelId(value: string): value is EmbeddedModelId {
  return Object.hasOwn(EMBEDDED_MODELS, value);
}

/** Full display label, e.g. "Qwen2.5-Coder 3B Instruct (Q4_K_M) — ~2GB download, good speed and quality — default". Used wherever the running model needs to be shown in full (the active-session badge, CLI startup logging). */
export function describeEmbeddedModel(id: EmbeddedModelId): string {
  const info = EMBEDDED_MODELS[id];
  return `${info.name} (${info.quant}) — ${info.sizeNote}`;
}
