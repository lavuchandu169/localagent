import Anthropic from "@anthropic-ai/sdk";
import type { ChatMessage, ChatRequest, ChatResponse, HealthCheckResult, ModelInfo, ModelProvider, StreamEvent, ToolCall } from "../types.js";
import { ProviderChatError } from "../types.js";
import { formatTextAttachment } from "../attachmentFormat.js";
import { plainProviderMessage } from "./providerErrors.js";

const DEFAULT_MODEL_ID = "claude-sonnet-5";

/** The four image formats attachments.ts (Task 1) ever classifies as an image — the only ones Anthropic's base64 image source accepts. */
type AnthropicImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const ANTHROPIC_IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Runtime-checks a value attachments.ts's own type only promises at compile time — `img.mediaType` can also arrive from a synced-down or hand-edited session record, which the type system can't guarantee is one of the four Anthropic actually accepts. */
function isAnthropicImageMediaType(mediaType: string): mediaType is AnthropicImageMediaType {
  return ANTHROPIC_IMAGE_MEDIA_TYPES.has(mediaType);
}

/**
 * Builds a user message's `content` — a plain string when there are no
 * attachments (unchanged from before this feature existed), or a
 * ContentBlockParam[] when there are: one image block per attached
 * image, then a single trailing text block combining the task text with
 * every attached text file, formatted the same way every provider folds
 * text attachments in (see openaiCompatible.ts and embeddedLlama.ts).
 * Omits the text block entirely for an attachment-only message with no
 * task text and no text attachments, rather than sending an empty one.
 */
function buildUserContent(m: ChatMessage): string | Anthropic.ContentBlockParam[] {
  if (!m.images?.length && !m.textAttachments?.length) return m.content;

  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const img of m.images ?? []) {
    // A corrupted/foreign session record could carry a mediaType Anthropic
    // doesn't accept — skip that one image rather than send a request
    // Anthropic will reject outright, or silently lie via a compile-time-only cast.
    if (!isAnthropicImageMediaType(img.mediaType)) continue;
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 },
    });
  }

  const textParts = [m.content, ...(m.textAttachments ?? []).map(formatTextAttachment)];
  const text = textParts.join("");
  if (text) blocks.push({ type: "text", text });

  return blocks;
}

/** Anthropic keeps the system prompt as a top-level request field, not a message with role "system". */
export function toAnthropicMessages(messages: ChatMessage[]): { system?: string; messages: Anthropic.MessageParam[] } {
  let system: string | undefined;
  const result: Anthropic.MessageParam[] = [];

  for (const m of messages) {
    if (m.role === "system") {
      system = system ? `${system}\n${m.content}` : m.content;
    } else if (m.role === "user") {
      result.push({ role: "user", content: buildUserContent(m) });
    } else if (m.role === "assistant") {
      if (!m.tool_calls || m.tool_calls.length === 0) {
        result.push({ role: "assistant", content: m.content });
      } else {
        const content: Anthropic.ContentBlockParam[] = [];
        if (m.content) content.push({ type: "text", text: m.content });
        for (const tc of m.tool_calls) {
          content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.arguments });
        }
        result.push({ role: "assistant", content });
      }
    } else if (m.role === "tool") {
      const block: Anthropic.ToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.tool_call_id ?? "",
        content: m.content,
      };
      // Anthropic wants all tool_results for one turn in a single user message —
      // merge into the previous one if it's still an in-progress tool_result group.
      const last = result[result.length - 1];
      const lastContent = last?.content;
      if (last?.role === "user" && Array.isArray(lastContent) && lastContent.every((b) => b.type === "tool_result")) {
        (lastContent as Anthropic.ToolResultBlockParam[]).push(block);
      } else {
        result.push({ role: "user", content: [block] });
      }
    }
  }

  return { system, messages: result };
}

export function toAnthropicTools(tools: ChatRequest["tools"]): Anthropic.Tool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));
}

export function fromAnthropicResponse(response: Anthropic.Message): ChatResponse {
  const toolCalls: ToolCall[] = [];
  let text = "";

  for (const block of response.content) {
    if (block.type === "text") text += block.text;
    else if (block.type === "tool_use") {
      toolCalls.push({ id: block.id, name: block.name, arguments: block.input as Record<string, unknown> });
    }
  }

  // input_tokens/output_tokens are the inclusive, billing-authoritative
  // totals per Anthropic's own docs — deliberately not the separate
  // cache_creation_input_tokens/cache_read_input_tokens fields, since this
  // app never sets cache_control and so never pays (or saves) anything on
  // that axis; the plain input/output totals are the real cost every
  // request here actually incurs.
  const usage = { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };

  if (toolCalls.length > 0) {
    return { turn: { type: "tool_calls", toolCalls, content: text || undefined }, usage, raw: response };
  }
  return { turn: { type: "final", content: text }, usage, raw: response };
}

/**
 * Talks to the real Anthropic API (Claude Sonnet 5) — the one provider in this
 * app that isn't local. Opt-in only: nothing about the Embedded/External-server
 * paths changes, and this sends file contents and task context over the network
 * to Anthropic. Credentials resolve in this order: an explicit `opts.apiKey`
 * (see resolveAnthropicApiKey in main.ts — an ANTHROPIC_API_KEY env var, then
 * a key saved via the in-app Settings panel), or, if neither is set, the
 * Anthropic SDK/CLI's own fallback chain (ANTHROPIC_AUTH_TOKEN, an
 * `ant auth login` profile) — untouched, exactly as before this app had any
 * concept of its own Anthropic settings.
 */
export class AnthropicProvider implements ModelProvider {
  id = "anthropic";
  private client: Anthropic;
  private model: string;

  constructor(opts?: { apiKey?: string; model?: string }) {
    this.client = new Anthropic({ apiKey: opts?.apiKey });
    this.model = opts?.model || DEFAULT_MODEL_ID;
  }

  async listModels(): Promise<ModelInfo[]> {
    return [{ id: this.model, local: false }];
  }

  async healthCheck(): Promise<HealthCheckResult> {
    try {
      await this.client.models.retrieve(this.model);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const { system, messages } = toAnthropicMessages(request.messages);
    try {
      const response = await this.client.messages.create(
        {
          model: this.model,
          max_tokens: request.maxTokens ?? 8192,
          system,
          messages,
          tools: toAnthropicTools(request.tools),
        },
        { signal: request.signal }
      );
      return fromAnthropicResponse(response);
    } catch (err: any) {
      if (err instanceof ProviderChatError) throw err;
      const status = typeof err?.status === "number" ? err.status : undefined;
      throw new ProviderChatError(plainProviderMessage(err instanceof Error ? err.message : String(err), status), {
        status,
        retryable: status === 429,
      });
    }
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const { system, messages } = toAnthropicMessages(request.messages);
    try {
      const stream = this.client.messages.stream(
        {
          model: this.model,
          max_tokens: request.maxTokens ?? 8192,
          system,
          messages,
          tools: toAnthropicTools(request.tools),
        },
        { signal: request.signal }
      );

      // Anthropic's own content_block index counts every block (text AND
      // tool_use alike) — StreamEvent.index must count only tool_use
      // blocks, since that's what lines up with response.turn.toolCalls'
      // own positions. This map translates one to the other.
      const toolIndexByBlockIndex = new Map<number, number>();
      let nextToolIndex = 0;

      for await (const event of stream) {
        if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          const toolIndex = nextToolIndex++;
          toolIndexByBlockIndex.set(event.index, toolIndex);
          yield { type: "tool_call_start", index: toolIndex, name: event.content_block.name };
        } else if (event.type === "content_block_delta") {
          if (event.delta.type === "text_delta") {
            yield { type: "text", text: event.delta.text };
          } else if (event.delta.type === "input_json_delta") {
            const toolIndex = toolIndexByBlockIndex.get(event.index);
            if (toolIndex !== undefined) {
              yield { type: "tool_call_delta", index: toolIndex, argumentsDelta: event.delta.partial_json };
            }
          }
        }
      }

      const message = await stream.finalMessage();
      yield { type: "done", response: fromAnthropicResponse(message) };
    } catch (err: any) {
      if (err instanceof ProviderChatError) throw err;
      const status = typeof err?.status === "number" ? err.status : undefined;
      throw new ProviderChatError(plainProviderMessage(err instanceof Error ? err.message : String(err), status), {
        status,
        retryable: status === 429,
      });
    }
  }
}
