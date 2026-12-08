import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { numberedSteps, unfinishedSteps } from "../../taskSteps.js";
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

const TASK = "Make three changes. 1) Add divide to src/math.js. 2) Add a check for divide to test/math.test.js. 3) Create docs/math.md that lists the functions.";

console.log("numberedSteps:");
{
  const steps = numberedSteps(TASK);
  check("finds three steps", steps.length === 3);
  check("each step keeps its own file", steps[0]?.files[0] === "src/math.js" && steps[1]?.files[0] === "test/math.test.js" && steps[2]?.files[0] === "docs/math.md");
  check("the '1.' style also works", numberedSteps("1. Edit a.ts 2. Edit b.ts").length === 2);
  check("one step is not a list", numberedSteps("1) Edit a.ts").length === 0);
  check("a version number is not a step", numberedSteps("Upgrade to 2.0 and then 3.1 now").length === 0);
  check("numbers out of order are not steps", numberedSteps("2) Edit a.ts 3) Edit b.ts").length === 0);
  check("e.g. is not a file", numberedSteps("1) Fix it, e.g. quickly 2) Edit b.ts")[0]?.files.length === 0);
}

console.log("\nunfinishedSteps:");
{
  check("nothing changed: every step with a file is unfinished", unfinishedSteps(TASK, new Set()).length === 3);
  check("a step whose file was changed is done", unfinishedSteps(TASK, new Set(["src/math.js", "docs/math.md"])).map((s) => s.number).join() === "2");
  check("a ./ prefix or an absolute folder still matches", unfinishedSteps(TASK, new Set(["./src/math.js", "/tmp/w/test/math.test.js", "docs/math.md"])).length === 0);
  check("a task with no steps is never unfinished", unfinishedSteps("Fix src/math.js", new Set()).length === 0);
  check("a step that only reads is not a change", unfinishedSteps("1) Read src/a.ts 2) Add b to src/b.ts", new Set(["src/b.ts"])).length === 0);
}

console.log("\nthe agent:");
const final = (content: string): ChatResponse => ({ turn: { type: "final", content } });
const edit = (p: string, content: string): ChatResponse => ({ turn: { type: "tool_calls", toolCalls: [{ id: `e-${p}`, name: "edit_file", arguments: { path: p, content } }] } as ChatResponse["turn"] });
async function run(script: ChatResponse[], root: string) {
  // The files exist already: ACCEPT_EDITS accepts a change to an existing file without asking.
  for (const f of ["src/math.js", "test/math.test.js", "docs/math.md"]) {
    await fs.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fs.writeFile(path.join(root, f), "orig\n");
  }
  const provider = new MockProvider(script);
  const session = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "ACCEPT_EDITS" });
  const events: AgentEvent[] = [];
  for await (const e of session.run(TASK)) events.push(e);
  return { events, provider };
}
const nudged = (events: AgentEvent[]) => events.some((e) => e.type === "status" && e.message.includes("steps that are not done"));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-steps-"));
try {
  const r = await run([edit("src/math.js", "x\n"), edit("docs/math.md", "- divide\n"), final("All done."), edit("test/math.test.js", "t\n"), final("Now all done.")], root);
  check("a skipped step sends the model back once", nudged(r.events));
  check("the note names the skipped step and file", r.provider.receivedRequests.some((q) => q.messages.some((m) => m.role === "user" && m.content.includes("step 2 (test/math.test.js)"))));
  check("the skipped file is written after that", await fs.readFile(path.join(root, "test/math.test.js"), "utf8").then((t) => t === "t\n", () => false));
  const ok = await run([edit("src/math.js", "x\n"), edit("test/math.test.js", "t\n"), edit("docs/math.md", "d\n"), final("All done.")], root);
  check("a task with every step done is not sent back", !nudged(ok.events));
  const stubborn = await run([edit("src/math.js", "x\n"), final("Done."), final("Done."), final("Done.")], root);
  check("a model that keeps skipping is sent back at most twice", stubborn.events.filter((e) => e.type === "status" && e.message.includes("steps that are not done")).length === 2);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
