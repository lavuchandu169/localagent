/**
 * The line under the model picker that says where a task goes. A local model keeps everything on this machine (no line). Any other
 * choice sends the task, and the files the agent reads for it, to somebody else, so the person is told before they start (Microsoft
 * Store policy 10.5.2 asks for this; it is also just accurate). Kept apart from renderer.ts so it can be tested.
 */
export type ModelDestination = "local" | "anthropic" | "openai" | "gemini" | "router" | "custom-server";

export function dataNoticeFor(destination: ModelDestination): string | null {
  switch (destination) {
    case "local":
      return null;
    case "anthropic":
      return "Your task, and the files the agent reads for it, are sent to Anthropic with your own API key.";
    case "openai":
      return "Your task, and the files the agent reads for it, are sent to OpenAI with your own API key.";
    case "gemini":
      return "Your task, and the files the agent reads for it, are sent to Google (Gemini) with your own API key.";
    case "router":
      return "Your task, and the files the agent reads for it, are sent to whichever free-tier provider answers. The router picks it.";
    case "custom-server":
      return "Your task, and the files the agent reads for it, are sent to the server at the address you entered.";
  }
}
