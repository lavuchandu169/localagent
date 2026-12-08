import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { AgentSession } from "../../agent.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider } from "../../providers/mockProvider.js";
import type { AgentEvent, ChatResponse } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const final = (content: string): ChatResponse => ({ turn: { type: "final", content } });
const toolCall = (name: string, args: Record<string, unknown>): ChatResponse => ({ turn: { type: "tool_calls", toolCalls: [{ id: `c-${name}`, name, arguments: args }] } as ChatResponse["turn"] });

async function run(root: string, script: ChatResponse[], task: string) {
  const provider = new MockProvider(script);
  const session = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "PLAN" });
  const events: AgentEvent[] = [];
  for await (const event of session.run(task)) events.push(event);
  const done = events.find((e) => e.type === "done") as Extract<AgentEvent, { type: "done" }> | undefined;
  return { events, done, provider, session };
}
const nudged = (events: AgentEvent[]) => events.some((e) => e.type === "status" && e.message.includes("named files that do not exist"));

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-ungrounded-"));
try {
  await fs.mkdir(path.join(root, "src/payments"), { recursive: true });
  await fs.writeFile(path.join(root, "src/payments/retry.js"), "const MAX_ATTEMPTS = 4;\n");

  console.log("an answer that invents file names with no look at the project:");
  {
    const r = await run(root, [final("The logic is in src/retry/retry.ts."), toolCall("read_file", { path: "src/payments/retry.js" }), final("It is in src/payments/retry.js: 4 attempts.")], "How does payment retry work?");
    check("is sent back once", nudged(r.events));
    check("the note names the invented path", r.provider.receivedRequests.some((q) => q.messages.some((m) => m.role === "user" && m.content.includes("src/retry/retry.ts"))));
    check("the invented answer is not shown as the result", r.done?.success === true && r.done.summary.includes("src/payments/retry.js"));
  }

  console.log("\nan answer that names only real files:");
  {
    const r = await run(root, [final("It is in src/payments/retry.js.")], "Where is the retry code?");
    check("is accepted as it is", !nudged(r.events) && r.done?.success === true);
  }

  console.log("\nan answer that names a file the model's own tool call used:");
  {
    const r = await run(root, [toolCall("read_file", { path: "src/gone/x.js" }), final("src/gone/x.js does not exist in this project.")], "Is there src/gone/x.js?");
    check("is not sent back", !nudged(r.events));
    const r2 = await run(root, [toolCall("read_file", { path: "src/gone/y.js" }), final("I looked for src/gone/y.js and it is not there.")], "Look around.");
    check("a path the model asked a tool about is not counted", !nudged(r2.events));
  }

  console.log("\nan answer that lists the folder and then invents a file:");
  {
    const r = await run(root, [toolCall("list_directory", { path: "." }), final("The code is in src/payments/retry.ts."), toolCall("read_file", { path: "src/payments/retry.js" }), final("It is in src/payments/retry.js.")], "How does payment retry work?");
    check("is sent back although the model did list the folder", nudged(r.events));
    check("the corrected answer is the result", r.done?.success === true && r.done.summary.includes("retry.js"));
  }

  console.log("\nan answer that shows code from a real file the model never read:");
  {
    const fenced = "The file src/payments/retry.js has:\n```js\nconst { retry } = require('async-retry');\n```";
    const r = await run(root, [final(fenced), toolCall("read_file", { path: "src/payments/retry.js" }), final("It sets MAX_ATTEMPTS to 4.")], "How does payment retry work?");
    const sawNote = r.provider.receivedRequests.some((q) => q.messages.some((m) => m.role === "user" && m.content.includes("you have not read it")));
    check("the answer written from memory is not kept in the conversation", !r.session.getMessages().some((m) => m.role === "assistant" && m.content.includes("async-retry")));
    check("is sent back to read it", r.events.some((e) => e.type === "status" && e.message.includes("has not read")) && sawNote);
    check("the answer after reading is the result", r.done?.success === true && r.done.summary.includes("MAX_ATTEMPTS"));
    const r2 = await run(root, [toolCall("read_file", { path: "src/payments/retry.js" }), final(fenced)], "How does payment retry work?");
    check("is accepted when the model did read the file", !r2.events.some((e) => e.type === "status" && e.message.includes("has not read")));
    const r3 = await run(root, [final("The file src/payments/retry.js sets MAX_ATTEMPTS.")], "Where is the retry code?");
    check("a short answer with no code block is accepted without a read", !r3.events.some((e) => e.type === "status" && e.message.includes("has not read")));
    const prose = "The retry logic is in src/payments/retry.js. It tries 3 times.";
    const r5 = await run(root, [toolCall("list_directory", { path: "src" }), final(prose), toolCall("read_file", { path: "src/payments/retry.js" }), final("It tries 4 times.")], "How does payment retry work in this project?");
    check("a prose answer about this project is sent back when the file was only listed", r5.events.some((e) => e.type === "status" && e.message.includes("has not read")) && r5.done?.summary === "It tries 4 times.");
    const r6 = await run(root, [final(prose)], "How does payment retry work?");
    check("a prose answer to a question that does not say 'this project' is accepted", !r6.events.some((e) => e.type === "status" && e.message.includes("has not read")));
    const r4 = await run(root, [final(fenced), final(fenced)], "q");
    check("is sent back only once", r4.events.filter((e) => e.type === "status" && e.message.includes("has not read")).length === 1);
  }

  console.log("\nan invented bare file name in an answer about this project:");
  {
    const r = await run(root, [final("The delays are in payment.config.ts."), toolCall("read_file", { path: "src/payments/retry.js" }), final("The delay is in retry.js.")], "How does payment retry work in this project?");
    check("is sent back", nudged(r.events));
    const r2 = await run(root, [final("You could put it in payment.config.ts.")], "How do I organise settings in a Node app?");
    check("a general question is not checked for bare names", !nudged(r2.events));
  }

  console.log("\na path the user asked to create:");
  {
    const r = await run(root, [final("I will create src/new/file.ts for you.")], "Please create src/new/file.ts");
    check("is not counted as invented", !nudged(r.events));
  }

  console.log("\na model that keeps inventing:");
  {
    const r = await run(root, [final("See src/a/b.ts."), final("Still src/a/b.ts."), final("Again src/a/b.ts.")], "q");
    const warned = r.events.filter((e) => e.type === "status" && e.message.startsWith("Warning:") && e.message.includes("src/a/b.ts"));
    check("the answer that stands carries a warning that it names missing files", warned.length === 1);
    check("is sent back at most twice, then its answer stands", r.events.filter((e) => e.type === "status" && e.message.includes("named files that do not exist")).length === 2 && r.done !== undefined);
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
