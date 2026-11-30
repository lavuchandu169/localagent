import type { ChatHistoryItem, ChatModelFunctionCall, ChatModelFunctions } from "node-llama-cpp";
import type { ChatMessage, ChatRequest, ChatResponse, HealthCheckResult, ModelInfo, ModelProvider, StreamEvent, ToolCall } from "../types.js";
import { EMBEDDED_MODELS, isEmbeddedModelId, type EmbeddedModelId } from "../models.js";
import { formatTextAttachment } from "../attachmentFormat.js";
import { AsyncEventQueue } from "./asyncEventQueue.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Builds a user turn's text — the task text plus, for each attachment,
 * an honest note folded in as plain text. Images specifically: this app
 * never loads a vision-projector model alongside the text GGUF, so a
 * locally-running model genuinely cannot see an attached image — saying
 * so directly (rather than silently dropping it, or pretending it was
 * seen) is what lets the model itself tell the user it can't help with
 * that part, instead of confusingly ignoring the request. Text
 * attachments have no such limitation and fold in exactly like the
 * other two providers.
 */
function buildUserText(m: ChatMessage): string {
  let text = m.content;
  for (const img of m.images ?? []) {
    text += `\n\n[Attached image: ${img.name} — this local model can't see images.]`;
  }
  for (const att of m.textAttachments ?? []) {
    text += formatTextAttachment(att);
  }
  return text;
}

/**
 * Converts our provider-agnostic transcript into node-llama-cpp's
 * ChatHistoryItem[], folding each `tool` result message back onto the
 * ChatModelFunctionCall it answers (matched by tool_call_id) so the model
 * sees results the same way it saw the calls.
 */
export function toLlamaHistory(messages: ChatMessage[]): ChatHistoryItem[] {
  const history: ChatHistoryItem[] = [];
  const callsById = new Map<string, ChatModelFunctionCall>();

  for (const m of messages) {
    if (m.role === "system") {
      history.push({ type: "system", text: m.content });
    } else if (m.role === "user") {
      history.push({ type: "user", text: buildUserText(m) });
    } else if (m.role === "assistant") {
      const response: Array<string | ChatModelFunctionCall> = [];
      if (m.content) response.push(m.content);
      for (const tc of m.tool_calls ?? []) {
        const call: ChatModelFunctionCall = {
          type: "functionCall",
          name: tc.name,
          params: tc.arguments,
          result: undefined,
        };
        callsById.set(tc.id, call);
        response.push(call);
      }
      history.push({ type: "model", response });
    } else if (m.role === "tool") {
      const call = m.tool_call_id ? callsById.get(m.tool_call_id) : undefined;
      if (call) call.result = m.content;
    }
  }

  return history;
}

/** Tool schemas only — node-llama-cpp grammar-constrains generation against these, no handlers attached. */
export function toLlamaFunctions(tools: ChatRequest["tools"]): ChatModelFunctions | undefined {
  if (!tools || tools.length === 0) return undefined;
  const fns: Record<string, { description?: string; params?: unknown }> = {};
  for (const t of tools) {
    fns[t.name] = { description: t.description, params: t.inputSchema };
  }
  return fns as ChatModelFunctions;
}

interface LlamaGenerateResult {
  response: string;
  functionCalls?: { functionName: string; params: unknown }[];
}

/** Scans for top-level {...} substrings, respecting string literals so braces inside strings don't throw off the depth count. */
function findJsonObjectCandidates(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && start !== -1) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  return candidates;
}

/**
 * Escapes `"` characters that don't look like a real JSON string boundary —
 * recovers the specific mistake observed live from Qwen2.5-Coder 1.5B: it
 * escapes most embedded quotes correctly (e.g. in a large HTML/code
 * `content` value) but occasionally leaves one pair raw, which breaks
 * JSON.parse even though the object is otherwise well-formed. A `"` is
 * judged a real boundary only if what's immediately around it looks like
 * one — opening a key/value (preceded by `{ [ , :` or whitespace after
 * those, or the very start of the string) or closing one (followed by
 * `, } ] :` or whitespace before those). Anything else is almost certainly
 * literal content the model forgot to escape, so it gets escaped here
 * instead. Already-escaped quotes (preceded by a backslash) are left alone.
 * Best-effort only: used solely as a second attempt after a direct
 * JSON.parse has already failed, so a candidate this can't actually fix
 * just fails again exactly as before — no regression versus not trying.
 */
/**
 * Rewrites a Python-style triple-quoted string (`"""..."""`) into a single
 * valid JSON string — recovers a second specific live failure mode from
 * Qwen2.5-Coder 1.5B: instead of escaping a multi-line `content` value as
 * `"line1\nline2"`, it wrapped the raw, literal multi-line text in Python's
 * own triple-quote syntax, which JSON has no equivalent for. Neither a
 * direct JSON.parse nor repairUnescapedQuotes (which only fixes stray
 * quote characters, never raw control characters) can recover that on
 * their own. Finds each `"""..."""` span and re-escapes its exact inner
 * text — backslashes and quotes first, then literal newlines/carriage
 * returns/tabs — into one properly quoted JSON string with the same
 * content. Best-effort only, same spirit as repairUnescapedQuotes: tried
 * after a direct parse has already failed, so a candidate this can't
 * actually fix just fails again exactly as before.
 */
function repairTripleQuotedStrings(text: string): string {
  return text.replace(/"""([\s\S]*?)"""/g, (_match, inner: string) => {
    const escaped = inner
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r\n/g, "\\n")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\n")
      .replace(/\t/g, "\\t");
    return `"${escaped}"`;
  });
}

function repairUnescapedQuotes(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '"' || text[i - 1] === "\\") {
      result += ch;
      continue;
    }
    const before = text.slice(Math.max(0, i - 4), i);
    const after = text.slice(i + 1, i + 5);
    const looksLikeOpen = i === 0 || /[{[,:]\s*$/.test(before);
    const looksLikeClose = /^\s*[,}\]:]/.test(after);
    result += looksLikeOpen || looksLikeClose ? '"' : '\\"';
  }
  return result;
}

function isToolCallShape(parsed: unknown): parsed is { name: string; arguments: Record<string, unknown> } {
  return (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    typeof (parsed as any).name === "string" &&
    typeof (parsed as any).arguments === "object" &&
    (parsed as any).arguments !== null &&
    !Array.isArray((parsed as any).arguments)
  );
}

/**
 * Some GGUF quantizations (e.g. Qwen's own Qwen2.5-Coder-Instruct GGUFs) mis-flag
 * their <tool_call> control token as a regular token, so node-llama-cpp can't
 * grammar-constrain generation into it — the model falls back to free text that
 * still happens to be shaped like the call it wanted to make, sometimes with its
 * own explanatory prose before or after. Recover that here rather than treating
 * it as a final answer: find every top-level {...} object anywhere in the
 * response (unwrapping one optional markdown fence first) and return the last
 * one shaped like `{"name": string, "arguments": object}` — last, because a
 * trailing call is the model's actual next action, not an example it mentioned
 * in passing.
 */
/** Correctness audit finding (provider Medium #2): this function's own
 * doc comment above says the recovered call can have "its own
 * explanatory prose before or after" the JSON — rawMatch is the exact
 * span to treat as "the recovered call" when a caller (fromLlamaResult)
 * locates it within the original response text and keeps whatever
 * surrounds it as real explanatory text. When the JSON was inside a
 * fenced block, rawMatch is the WHOLE fence (including the ``` markers),
 * not just the inner JSON — otherwise the fence markers themselves would
 * get treated as "surrounding prose" and leak into the kept text. */
export function tryParseFallbackToolCall(response: string): { name: string; arguments: Record<string, unknown>; rawMatch: string } | null {
  const trimmed = response.trim();
  // Every fenced block is searched, the last one first. Only the first
  // block was searched before, and a real 7B model lost three edits in a
  // row that way: it showed the new file in a ```js block and then put
  // the edit_file call in a ```json block after it.
  const fences = [...trimmed.matchAll(/```[A-Za-z0-9_-]*\s*([\s\S]*?)\s*```/g)];
  for (let f = fences.length - 1; f >= 0; f--) {
    const found = parseToolCallIn(fences[f]![1]!);
    if (found) return { ...found.call, rawMatch: fences[f]![0] };
  }
  // With no call in a fenced block, look in the text outside the blocks.
  if (fences.length > 0) {
    let outside = trimmed;
    for (const fence of fences) outside = outside.replace(fence[0], "");
    const found = parseToolCallIn(outside);
    return found ? { ...found.call, rawMatch: found.raw } : null;
  }
  const found = parseToolCallIn(trimmed);
  return found ? { ...found.call, rawMatch: found.raw } : null;
}

/** The last object in the text that is shaped like a tool call, with the exact text it was parsed from. */
function parseToolCallIn(searchText: string): { call: { name: string; arguments: Record<string, unknown> }; raw: string } | null {
  const candidates = findJsonObjectCandidates(searchText);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i]!;
    // Tried in order of how much repair each needs: a well-formed
    // candidate parses on the first attempt; one with only the
    // triple-quote mistake or only the stray-quote mistake is fixed by
    // its own repair alone; one with both mistakes together needs both
    // repairs composed.
    const attempts = [candidate, repairTripleQuotedStrings(candidate), repairUnescapedQuotes(candidate), repairUnescapedQuotes(repairTripleQuotedStrings(candidate))];
    // A model that copies a prompt template can double the outer braces: {{"name": ...}}.
    const inner = /^\{\s*\{[\s\S]*\}\s*\}$/.test(candidate) ? candidate.slice(1, -1).trim() : null;
    if (inner) attempts.push(inner, repairUnescapedQuotes(inner));
    let parsed: unknown;
    for (const attempt of attempts) {
      try {
        parsed = JSON.parse(attempt);
        break;
      } catch {
        parsed = undefined;
      }
    }
    if (parsed !== undefined && isToolCallShape(parsed)) return { call: { name: parsed.name, arguments: parsed.arguments }, raw: candidate };
  }
  return null;
}

/**
 * Turns a plain-text reply into a tool call when the text holds one.
 * Returns null when it does not. With allowedNames, only a call to one
 * of those tools counts: a custom server's model can write any JSON.
 */
export function recoverToolCallFromText(text: string, allowedNames?: ReadonlySet<string>): { toolCalls: ToolCall[]; content: string | undefined } | null {
  const fallback = tryParseFallbackToolCall(text);
  if (!fallback) return null;
  if (allowedNames && !allowedNames.has(fallback.name)) return null;
  // rawMatch is the exact text of the call. What is left around it is
  // real explanation from the model, so it is kept.
  const matchIndex = text.indexOf(fallback.rawMatch);
  const content =
    matchIndex === -1 ? undefined : [text.slice(0, matchIndex).trim(), text.slice(matchIndex + fallback.rawMatch.length).trim()].filter(Boolean).join("\n\n") || undefined;
  return { toolCalls: [{ id: "call_0", name: fallback.name, arguments: fallback.arguments }], content };
}

export const DOWNLOAD_ATTEMPTS = 3;

/** A failed HTTP request of the download library: it has the status and the URL. */
export function isDownloadHttpFailure(err: unknown): err is { statusCode: number; url: string } {
  return typeof (err as any)?.statusCode === "number" && typeof (err as any)?.url === "string";
}

/**
 * A failure of the network itself, with no HTTP status: the connection dropped, the name did not
 * resolve, the request timed out. Seen live as 'Failed to fetch manifest for resolving URI "hf:…":
 * TypeError: fetch failed' when the connection went away during a download.
 */
export function isDownloadNetworkFailure(err: unknown): boolean {
  const text = [(err as any)?.message, (err as any)?.cause?.message, (err as any)?.code, (err as any)?.cause?.code].filter((x) => typeof x === "string").join(" ");
  return /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|network|terminated|UND_ERR/i.test(text);
}

/** A status that a new attempt can get past: an expired link (403), a timeout, a rate limit, a server error. Not 404: the model is not there. */
function isRetryableDownloadStatus(status: number): boolean {
  return status === 403 || status === 408 || status === 429 || status >= 500;
}

/**
 * Runs a model download, and runs it again when it stops with an HTTP
 * error that a new attempt can get past. Seen live: the signed link of
 * a 4 GB file expired at 94% (HTTP 403). A new attempt gets a new link
 * and continues from the part that is already on disk. The last
 * failure is given as a short message, without the long signed URL.
 */
export async function downloadWithRetry<T>(download: () => Promise<T>, opts: { signal?: AbortSignal; attempts?: number; delayMs?: number } = {}): Promise<T> {
  const attempts = opts.attempts ?? DOWNLOAD_ATTEMPTS;
  const delayMs = opts.delayMs ?? 1500;
  for (let attempt = 1; ; attempt++) {
    try {
      return await download();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (!isDownloadHttpFailure(err) && isDownloadNetworkFailure(err)) {
        // The connection failed, not the server: wait a moment, then try again.
        if (attempt < attempts) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
          continue;
        }
        throw new Error("Could not reach the download server. Check your internet connection and try again. A model that is already on this computer needs no download.");
      }
      if (!isDownloadHttpFailure(err)) throw err;
      if (attempt < attempts && isRetryableDownloadStatus(err.statusCode)) continue;
      throw new Error(
        err.statusCode === 404
          ? "The model file was not found at the download address (HTTP 404). Check the model name."
          : `The model download stopped (HTTP ${err.statusCode}) after ${attempt} attempt${attempt === 1 ? "" : "s"}. Try again: the download continues from the part that is already saved.`
      );
    }
  }
}

export function fromLlamaResult(result: LlamaGenerateResult): ChatResponse {
  if (result.functionCalls && result.functionCalls.length > 0) {
    const toolCalls: ToolCall[] = result.functionCalls.map((fc, i) => ({
      id: `call_${i}`,
      name: fc.functionName,
      arguments: (fc.params ?? {}) as Record<string, unknown>,
    }));
    return { turn: { type: "tool_calls", toolCalls, content: result.response || undefined }, raw: result };
  }

  const recovered = recoverToolCallFromText(result.response);
  if (recovered) return { turn: { type: "tool_calls", ...recovered, recoveredFromTextFallback: true }, raw: result };

  return { turn: { type: "final", content: result.response }, raw: result };
}

/** Pure so it's directly testable without a real model/GPU — the actual
 * decision of what to tell the user about GPU acceleration. */
export function describeGpuStatus(gpu: "metal" | "cuda" | "vulkan" | false, gpuLayers: number): string {
  if (gpu !== false && gpuLayers > 0) {
    const label = gpu === "metal" ? "Metal" : gpu === "cuda" ? "CUDA" : "Vulkan";
    return `Embedded model ready — ${label} GPU (${gpuLayers} layers offloaded)`;
  }
  return "Embedded model ready — CPU only (no GPU backend detected)";
}

/**
 * Runs a GGUF model in-process via node-llama-cpp — no server, no other app.
 * Uses the low-level LlamaChat.generateResponse() rather than
 * LlamaChatSession: LlamaChatSession's `functions` carry handlers that the
 * library calls (and executes) internally mid-generation, which would let
 * tools run before PermissionEngine ever sees them. generateResponse()
 * instead grammar-constrains against schema-only functions and returns the
 * requested calls to us, so AgentSession's permission-check → execute →
 * append-result → repeat loop (Section 68 boundary) is unchanged from the
 * OpenAICompatibleProvider path.
 */
/** Default throttle for "perf" stream-event emission — frequent enough to
 * feel live, far below the cost of a per-token DOM update this avoided
 * (see rafCoalesce.ts's own doc comment for the exact failure mode a
 * per-event-cycle UI write causes on a high-frequency stream). */
export const PERF_SAMPLE_INTERVAL_MS = 300;

/** The actual context window this provider ever creates (see loadChat's
 * createContext call below) — also passed to loadModel's gpuLayers.fitContext
 * so "auto" GPU-layer offloading sizes its VRAM math against this real cap
 * instead of defaulting to a context sized for the model's full trained
 * window (which can be far larger, e.g. 128K), which otherwise leaves
 * VRAM headroom unused and fewer layers offloaded than the hardware could
 * actually support. Kept as one constant so loadModel and createContext
 * can never silently drift apart. */
export const EMBEDDED_CONTEXT_SIZE = 8192;

export interface PerfSample {
  tokensPerSecond: number;
  contextUsedTokens: number;
  contextSizeTokens: number;
}

export interface PerfSamplerState {
  lastEmitAtMs: number;
  lastOutputTokens: number;
}

/**
 * Decides whether enough wall-clock time has passed since the last
 * emission to report a fresh "perf" stream event, and if so, computes
 * the INSTANTANEOUS tokens/sec since that last emission (not a
 * cumulative average — see StreamEvent's "perf" doc comment in
 * types.ts for why). Pure — all state passed in and returned
 * explicitly, nothing closed over — specifically so this throttling/
 * rate math has direct test coverage: the real call site (chatStream,
 * driven by node-llama-cpp's native callbacks against a real loaded
 * GGUF model) can't be unit tested directly.
 */
export function maybeSamplePerf(
  state: PerfSamplerState,
  now: number,
  currentOutputTokens: number,
  contextUsedTokens: number,
  contextSizeTokens: number,
  intervalMs: number = PERF_SAMPLE_INTERVAL_MS
): { sample: PerfSample | null; nextState: PerfSamplerState } {
  const elapsedMs = now - state.lastEmitAtMs;
  if (elapsedMs < intervalMs) {
    return { sample: null, nextState: state };
  }
  const deltaTokens = currentOutputTokens - state.lastOutputTokens;
  const tokensPerSecond = elapsedMs > 0 ? deltaTokens / (elapsedMs / 1000) : 0;
  return {
    sample: { tokensPerSecond, contextUsedTokens, contextSizeTokens },
    nextState: { lastEmitAtMs: now, lastOutputTokens: currentOutputTokens },
  };
}

export const MODEL_LOAD_FAILED_TEXT = "The model was downloaded but could not be loaded";

const MEMORY_ERROR = /memory|vram|alloc|\boom\b/i;
const GPU_ERROR = /vulkan|cuda|metal|\bgpu\b|device/i;
const BARE_LOAD_ERROR = /^failed to load model\.?$/i;

/** True when the file starts with the GGUF magic, i.e. it is at least not an obviously corrupt or truncated download. */
async function looksLikeGguf(modelPath: string): Promise<boolean> {
  try {
    const handle = await fs.open(modelPath, "r");
    try {
      const buf = Buffer.alloc(4);
      const { bytesRead } = await handle.read(buf, 0, 4, 0);
      return bytesRead === 4 && buf.toString("latin1") === "GGUF";
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/**
 * A CPU retry only helps a memory or GPU-backend problem. A corrupt or
 * unreadable file fails the same way on the CPU, after a slow start-up, so it
 * is shown at once. The native backend's own bare "Failed to load model" is
 * what a GPU/VRAM failure reports, so it counts when the file itself looks fine.
 */
export async function shouldRetryOnCpu(err: unknown, modelPath: string): Promise<boolean> {
  const text = (err instanceof Error ? err.message : String(err)).trim();
  if (!(await looksLikeGguf(modelPath))) return false;
  return MEMORY_ERROR.test(text) || GPU_ERROR.test(text) || BARE_LOAD_ERROR.test(text);
}

/**
 * The plain "Failed to load model" from the native backend says nothing about
 * what to do next. Adds the cause, only blames memory when the error points at
 * it, and says where the file is kept (the app does not delete it) and where
 * to delete it.
 */
export async function describeModelLoadFailure(err: unknown, modelPath: string): Promise<string> {
  const cause = (err instanceof Error ? err.message : String(err)).trim().replace(/\.+$/, "") || "unknown error";
  const memory = MEMORY_ERROR.test(cause)
    ? ` This computer has ${(os.totalmem() / 1024 ** 3).toFixed(0)} GB of RAM: try a smaller model.`
    : "";
  return (
    `${MODEL_LOAD_FAILED_TEXT}: ${cause}.${memory} ` +
    `The file stays on disk at ${modelPath}; it is not deleted automatically. ` +
    `You can remove it in Settings \u2192 Downloaded models.`
  );
}

export class EmbeddedLlamaProvider implements ModelProvider {
  id = "embedded-llama";
  contextWindowTokens = EMBEDDED_CONTEXT_SIZE;
  recoversTextToolCalls = true;
  private chatPromise: Promise<import("node-llama-cpp").LlamaChat> | undefined;
  private model: import("node-llama-cpp").LlamaModel | undefined;
  private context: import("node-llama-cpp").LlamaContext | undefined;
  /** Stored so chatStream can read live tokensMeter/nextTokenIndex/
   * contextSize while generating — loadChat already creates this via
   * context.getSequence(), but previously only handed it to `new
   * LlamaChat(...)` and discarded its own reference. */
  private sequence: import("node-llama-cpp").LlamaContextSequence | undefined;
  /**
   * getLlama() returns a distinct native backend instance every call — its
   * own GPU device handle, thread pool, and addon-level state, separate
   * from (and outliving) whatever model/context are loaded on top of it.
   * It has its own dispose(), and previously nothing ever called it: only
   * the model and context were freed, leaking this instance every time a
   * provider was torn down. Starting a second provider while a leaked
   * Llama instance from a prior one was still alive crashed the whole
   * process with an uncaught native exception (see dispose() below).
   */
  private llama: import("node-llama-cpp").Llama | undefined;
  /** Set once loadChat() completes — a plain-language report of whether
   * GPU acceleration is actually active for this session, read by
   * agent.ts's turn loop (Task 1, Step 4a) and reported as a one-time
   * status message. `llama.gpu` and `model.gpuLayers` are both real,
   * documented properties on node-llama-cpp's own Llama/LlamaModel
   * classes — verified against its type definitions, not guessed. */
  gpuStatus: string | undefined;

  constructor(
    private opts: {
      /** A curated EmbeddedModelId, or a raw `hf:org/repo:quant` path typed directly (the "Custom local model" option) — resolved the same way either way, see loadChat. */
      size: string;
      onDownloadProgress?: (status: { totalSize: number; downloadedSize: number }) => void;
      /** Aborts an in-progress download — resolveModelFile rejects with an AbortError-shaped error when it fires. */
      signal?: AbortSignal;
    }
  ) {}

  private getChat(): Promise<import("node-llama-cpp").LlamaChat> {
    if (!this.chatPromise) this.chatPromise = this.loadChat();
    return this.chatPromise;
  }

  private async loadChat(): Promise<import("node-llama-cpp").LlamaChat> {
    const { getLlama, resolveModelFile, LlamaChat } = await import("node-llama-cpp");
    const uri = isEmbeddedModelId(this.opts.size) ? EMBEDDED_MODELS[this.opts.size].uri : this.opts.size;
    const modelPath = await downloadWithRetry(
      () =>
        resolveModelFile(uri, {
          cli: false,
          onProgress: this.opts.onDownloadProgress,
          signal: this.opts.signal,
        }),
      { signal: this.opts.signal }
    );
    let llama = await getLlama();
    this.llama = llama;
    // gpuLayers defaults to "auto", which sizes its VRAM-fitting math against
    // an "auto" contextSize (up to the model's full trained window) unless
    // told otherwise — fitContext tells it the real cap this provider
    // applies a few lines below, so layer offloading isn't computed against
    // headroom for a context that will never actually be created.
    let model: import("node-llama-cpp").LlamaModel;
    let cpuFallback = false;
    try {
      model = await llama.loadModel({ modelPath, gpuLayers: { fitContext: { contextSize: EMBEDDED_CONTEXT_SIZE } } });
    } catch (err) {
      console.error("[embedded-llama] loadModel failed:", err);
      if (!llama.gpu || !(await shouldRetryOnCpu(err, modelPath))) throw new Error(await describeModelLoadFailure(err, modelPath));
      // A GPU backend (Vulkan/CUDA) that can't take this model — often a driver or VRAM problem on Windows — fails with the same generic "Failed to load model". Retry on the CPU before giving up.
      try {
        await llama.dispose();
        llama = await getLlama({ gpu: false });
        this.llama = llama;
        model = await llama.loadModel({ modelPath });
        cpuFallback = true;
      } catch (cpuErr) {
        console.error("[embedded-llama] CPU retry failed:", cpuErr);
        throw new Error(await describeModelLoadFailure(cpuErr, modelPath));
      }
    }
    this.model = model;
    this.gpuStatus = cpuFallback ? "Embedded model ready — loaded on the CPU after the GPU failed: slower than usual" : describeGpuStatus(llama.gpu, model.gpuLayers);
    // contextSize defaults to "auto", which on a model with a large trained
    // context (e.g. this 7B model's 128K) can allocate a KV cache sized for
    // that whole window regardless of how much is actually used — measured
    // at ~2 tokens/sec even on a trivial prompt, consistent with the
    // resulting memory pressure, not anything about prompt size. Coding-agent
    // turns don't need anywhere near that; capping it keeps the KV cache
    // proportional to what a few files plus conversation history actually need.
    let context: import("node-llama-cpp").LlamaContext;
    try {
      context = await model.createContext({ contextSize: { max: EMBEDDED_CONTEXT_SIZE } });
    } catch (err) {
      throw new Error(await describeModelLoadFailure(err, modelPath));
    }
    this.context = context;
    const sequence = context.getSequence();
    this.sequence = sequence;
    return new LlamaChat({ contextSequence: sequence });
  }

  /**
   * Frees the loaded model weights and KV cache/context, THEN the native
   * backend instance itself (see the `llama` field's comment — skipping
   * this last step is what let two live backend instances collide and
   * crash the process). Order matters: the context and model must be torn
   * down first, since they reference the backend, not the other way
   * around. Safe to call even if loadChat() never ran or already failed.
   */
  async dispose(): Promise<void> {
    if (this.context && !this.context.disposed) await this.context.dispose();
    if (this.model && !this.model.disposed) await this.model.dispose();
    if (this.llama && !this.llama.disposed) await this.llama.dispose();
  }

  async listModels(): Promise<ModelInfo[]> {
    return (Object.keys(EMBEDDED_MODELS) as EmbeddedModelId[]).map((size) => ({ id: size, local: true }));
  }

  async healthCheck(): Promise<HealthCheckResult> {
    try {
      await this.getChat();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const chat = await this.getChat();
    const history = toLlamaHistory(request.messages);
    const functions = toLlamaFunctions(request.tools);
    const result = await chat.generateResponse(history, {
      functions,
      documentFunctionParams: true,
      // 2048 was too tight for any real file-editing task — edit_file needs
      // the model to reproduce a WHOLE file's new content as one argument,
      // not a diff, so anything past a small fixture file could get cut off
      // mid-generation. Verified live: a real ~190-line app.py truncated
      // mid-JSON well before the model could finish, even on a turn where
      // it was genuinely trying to comply. Still bounded by this session's
      // own contextSize cap (see loadChat's createContext call) — raising
      // this alone can't exceed whatever room is actually left in context.
      maxTokens: request.maxTokens ?? 4096,
      // Real bug report: the smallest embedded model (0.5B Q4_K_M), asked a
      // plain follow-up question, degenerated into the same short sentence
      // fragment repeating verbatim for 50+ repetitions — slow enough on
      // CPU to feel infinite long before hitting maxTokens, so the user had
      // to cancel manually. node-llama-cpp's own repeatPenalty default (1.1
      // over the last 64 tokens) is too weak to escape a confident
      // low-entropy loop on a model this small. DRY is the library's
      // purpose-built fix for exactly this shape of failure — per its own
      // doc comment, the right parameters make verbatim repetition
      // "impossible" — and is off unless explicitly enabled. strength: 0.8
      // is the library's own recommended value.
      dryRepeatPenalty: { strength: 0.8 },
      signal: request.signal,
    });
    return fromLlamaResult(result);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const chat = await this.getChat();
    const history = toLlamaHistory(request.messages);
    const functions = toLlamaFunctions(request.tools);
    const queue = new AsyncEventQueue<StreamEvent>();
    const knownCallIndices = new Set<number>();

    // Sampled from both callbacks below — tool-call argument JSON is real
    // generated output too, not just prose, so speed/context feedback
    // should keep updating through either shape of output, not only text.
    const sequence = this.sequence;
    let perfState: PerfSamplerState = { lastEmitAtMs: Date.now(), lastOutputTokens: sequence?.tokenMeter.usedOutputTokens ?? 0 };
    const samplePerf = () => {
      if (!sequence) return;
      const { sample, nextState } = maybeSamplePerf(perfState, Date.now(), sequence.tokenMeter.usedOutputTokens, sequence.nextTokenIndex, sequence.contextSize);
      perfState = nextState;
      if (sample) queue.push({ type: "perf", ...sample });
    };

    const generation = chat
      .generateResponse(history, {
        functions,
        documentFunctionParams: true,
        maxTokens: request.maxTokens ?? 4096,
        // See chat()'s matching comment above — same real bug report, same
        // fix, kept identical between the streaming and non-streaming
        // paths so a repetition loop can't resurface on just one of them.
        dryRepeatPenalty: { strength: 0.8 },
        signal: request.signal,
        onTextChunk: (text: string) => {
          queue.push({ type: "text", text });
          samplePerf();
        },
        onFunctionCallParamsChunk: (chunk: { callIndex: number; functionName: string; paramsChunk: string; done: boolean }) => {
          if (!knownCallIndices.has(chunk.callIndex)) {
            knownCallIndices.add(chunk.callIndex);
            queue.push({ type: "tool_call_start", index: chunk.callIndex, name: chunk.functionName });
          }
          queue.push({ type: "tool_call_delta", index: chunk.callIndex, argumentsDelta: chunk.paramsChunk });
          samplePerf();
        },
      })
      .then(
        (result) => {
          const response = fromLlamaResult(result);
          // The ONLY way fromLlamaResult produces a tool_calls turn without
          // result.functionCalls being populated is its own text-fallback
          // recovery (tryParseFallbackToolCall) — a mis-flagged <tool_call>
          // token streamed through onTextChunk as what looked like prose
          // but was actually serialized call JSON. That streamed "text"
          // was never real prose, so it must be discarded before done.
          const usedTextFallback = response.turn.type === "tool_calls" && (!result.functionCalls || result.functionCalls.length === 0);
          if (usedTextFallback) queue.push({ type: "reset" });
          queue.push({ type: "done", response });
          queue.end();
        },
        (err) => {
          queue.fail(err);
        }
      );

    yield* queue;
    await generation;
  }
}
