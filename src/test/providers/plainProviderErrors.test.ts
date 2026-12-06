import { plainProviderMessage } from "../../providers/providerErrors.js";
import { AnthropicProvider } from "../../providers/anthropicProvider.js";
import { ProviderChatError } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("\nProvider errors in plain words:");
const raw = 'Could not resolve authentication method. Expected either apiKey or authToken to be set. Or for one of the "X-Api-Key" or "Authorization" headers to be explicitly omitted';
const noKey = plainProviderMessage(raw);
check("the raw Anthropic 'no key' text becomes a plain instruction", /No API key is set/.test(noKey) && /Settings/.test(noKey));
check("the plain text does not repeat the SDK jargon", !/authToken|X-Api-Key/.test(noKey));
const bad = plainProviderMessage("invalid x-api-key", 401);
check("a 401 says the key was not accepted", /did not accept your API key/.test(bad));
check("a 401 keeps the original detail", bad.includes("invalid x-api-key"));
check("an unrelated message is unchanged", plainProviderMessage("Provider is overloaded") === "Provider is overloaded");
check("a 429 message is unchanged", plainProviderMessage("rate limited", 429) === "rate limited");

console.log("\nThrough AnthropicProvider:");
{
  const provider = new AnthropicProvider({ apiKey: "test-key" });
  // @ts-expect-error -- reach into the SDK client to simulate the failure
  provider["client"].messages.create = async () => {
    throw new Error(raw);
  };
  try {
    await provider.chat({ model: "claude-sonnet-5", messages: [{ role: "user", content: "hi" }] });
    check("chat throws", false);
  } catch (err) {
    check("chat throws a plain-words ProviderChatError", err instanceof ProviderChatError && /No API key is set/.test(err.message));
    check("it is still not retryable", err instanceof ProviderChatError && err.retryable === false);
  }
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
