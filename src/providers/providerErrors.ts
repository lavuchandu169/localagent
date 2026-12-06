import { ProviderChatError } from "../types.js";

/**
 * Correctness finding (code-review-and-quality pass): only AnthropicProvider
 * wrapped its ENTIRE chat()/chatStream() body in a try/catch that converts
 * any non-ProviderChatError failure into one. Every other provider
 * (OpenAI, Gemini, and the shared OpenAICompatibleProvider that
 * FreeLLMAPI delegates to) only ever threw a ProviderChatError from their
 * own `if (!res.ok)` branch — a failure in fetch() ITSELF (network down,
 * DNS failure, TLS error, a client-side abort) or in `res.json()` never
 * reaches that branch at all, and propagated as a bare Error instead.
 * agent.ts's fallback-to-another-provider path checks
 * `err instanceof ProviderChatError && err.retryable` — a bare Error
 * never satisfies that, so a plain transient network blip against (say)
 * OpenAI hard-failed the whole task instead of falling back to a
 * configured second provider, exactly the case Anthropic already
 * handled correctly.
 *
 * Call this from each provider's own catch block, at the outermost
 * try/catch wrapping its real chat()/chatStream() work. Always
 * `retryable: false`: a real 429 is already classified `retryable: true`
 * by its own throw site before this ever runs, so anything reaching here
 * by definition wasn't one.
 */
export function wrapNonProviderError(err: unknown): never {
  if (err instanceof ProviderChatError) throw err;
  const message = err instanceof Error ? err.message : String(err);
  throw new ProviderChatError(plainProviderMessage(message), { retryable: false });
}

/**
 * Says a raw provider failure in plain words when it is one a new user meets first: a missing or wrong
 * API key. The Anthropic SDK throws "Could not resolve authentication method..." when no key is set,
 * which tells a person nothing. Other messages pass through unchanged, so no detail is lost.
 */
export function plainProviderMessage(message: string, status?: number): string {
  if (/could not resolve authentication method|no api key|api key (is )?(missing|required|not set)/i.test(message)) {
    return "No API key is set for this provider. Open Settings, choose the provider, and paste your key. (Or pick a local model, which needs no key.)";
  }
  if (status === 401 || /invalid x-api-key|incorrect api key|invalid api key|authentication_error/i.test(message)) {
    return `The provider did not accept your API key. Open Settings and check that the key is correct and still active. (${message})`;
  }
  return message;
}
