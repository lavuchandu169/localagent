import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { AgentSession } from "../../agent.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider } from "../../providers/mockProvider.js";
import type { ChatResponse } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-escaped-"));
try {
  await fs.writeFile(path.join(root, "math.js"), "function sum(a, b) {\n  return a - b;\n}\n");
  // The model writes the whole file as one line with literal backslash-n where each break belongs.
  const content = "function sum(a, b) {\\n  return a + b;\\n}\\nmodule.exports = { sum };\\n";
  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "edit_file", arguments: { path: "math.js", content } }] } as ChatResponse["turn"] },
    { turn: { type: "final", content: "Fixed sum." } },
  ];
  const session = new AgentSession({ workspaceRoot: root, model: "mock", provider: new MockProvider(script), tools: defaultToolRegistry(), permissionMode: "ACCEPT_EDITS" });
  const events = [];
  for await (const e of session.run("Fix sum in math.js")) events.push(e);
  const written = await fs.readFile(path.join(root, "math.js"), "utf8");
  check("the file on disk has real line breaks", written === "function sum(a, b) {\n  return a + b;\n}\nmodule.exports = { sum };\n");
  const change = events.find((e) => e.type === "tool.result" && e.call.name === "edit_file" && e.result.ok);
  check("the edit succeeded", !!change);
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
