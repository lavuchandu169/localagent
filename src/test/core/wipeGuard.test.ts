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
const edit = (args: Record<string, unknown>): ChatResponse => ({ turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: args }] } as ChatResponse["turn"] });

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-wipe-"));
const BIG = Array.from({ length: 100 }, (_, i) => `export function step${i}(record) { return { ...record, stage: ${i} }; }`).join("\n") + "\n";
async function run(args: Record<string, unknown>) {
  await fs.writeFile(path.join(root, "data.js"), BIG);
  const session = new AgentSession({ workspaceRoot: root, model: "mock", provider: new MockProvider([edit(args), final("ok")]), tools: defaultToolRegistry(), permissionMode: "ACCEPT_EDITS" });
  const events: AgentEvent[] = [];
  for await (const e of session.run("Change data.js")) events.push(e);
  const result = events.find((e) => e.type === "tool.result" && e.call.name === "edit_file") as Extract<AgentEvent, { type: "tool.result" }> | undefined;
  return { result, text: await fs.readFile(path.join(root, "data.js"), "utf8") };
}
try {
  check("the test file is big enough to matter", BIG.length > 2000);
  const wipe = await run({ path: "data.js", content: "// Reviewed 2026\n" });
  check("a rewrite that leaves almost nothing is refused", wipe.result?.result.ok === false && /removes most of the file/.test(wipe.result.result.error ?? ""));
  check("the file is untouched", wipe.text === BIG);
  const header = await run({ path: "data.js", content: "// Reviewed 2026\n" + BIG });
  check("a rewrite that keeps the file and adds a line is allowed", header.result?.result.ok === true && header.text.startsWith("// Reviewed 2026\n") && header.text.includes("step99"));
  const half = await run({ path: "data.js", content: BIG.slice(0, Math.floor(BIG.length * 0.6)) });
  check("a rewrite that keeps 60% is allowed", half.result?.result.ok === true);
  const gutted = await run({ path: "data.js", content: BIG.slice(0, Math.floor(BIG.length * 0.53)) });
  check("a rewrite that keeps only 53% is refused (a real 3B model dropped half of app.py this way)", gutted.result?.result.ok === false && /removes most of the file/.test(gutted.result.result.error ?? ""));
  const targeted = await run({ path: "data.js", old_string: "stage: 0 }", new_string: "stage: 0, x: 1 }" });
  check("old_string and new_string are not affected", targeted.result?.result.ok === true && targeted.text.includes("x: 1"));
  await fs.writeFile(path.join(root, "small.js"), "const a = 1;\n");
  const session = new AgentSession({ workspaceRoot: root, model: "mock", provider: new MockProvider([edit({ path: "small.js", content: "" }), final("ok")]), tools: defaultToolRegistry(), permissionMode: "ACCEPT_EDITS" });
  const events: AgentEvent[] = [];
  for await (const e of session.run("Change small.js")) events.push(e);
  check("a small file can be emptied", (await fs.readFile(path.join(root, "small.js"), "utf8")) === "");
  const fresh = new AgentSession({ workspaceRoot: root, model: "mock", provider: new MockProvider([edit({ path: "new.js", content: "x\n" }), final("ok")]), tools: defaultToolRegistry(), permissionMode: "ACCEPT_EDITS" });
  const freshEvents: AgentEvent[] = [];
  for await (const e of fresh.run("Create new.js")) freshEvents.push(e);
  const refused = freshEvents.some((e) => (e.type === "tool.result" && /removes most of the file/.test(e.result.error ?? "")) || (e.type === "status" && /removes most of the file/.test(e.message)));
  check("the guard does not refuse a new file", !refused);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
