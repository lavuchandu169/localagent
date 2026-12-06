import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { AgentSession } from "../../agent.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider, type MockScriptEntry } from "../../providers/mockProvider.js";
import { PermissionEngine } from "../../permissions.js";
import { rememberTool } from "../../tools/remember.js";
import { formatMemoryForPrompt, loadMemory, MEMORY_START } from "../../memory.js";
import type { AgentEvent, PermissionMode } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const call = (id: string, name: string, args: Record<string, unknown>): MockScriptEntry => ({ turn: { type: "tool_calls", toolCalls: [{ id, name, arguments: args }] } });
const final = (content: string): MockScriptEntry => ({ turn: { type: "final", content } });

const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-memagent-"));
const root = path.join(base, "proj");
const memoryDir = path.join(base, "memory");
await fs.mkdir(root, { recursive: true });

async function run(script: MockScriptEntry[], options: { mode?: PermissionMode; approve?: boolean; notes?: string | null; hasWorkspace?: boolean; task?: string } = {}) {
  const provider = new MockProvider(script);
  const asked: string[] = [];
  const session = new AgentSession({
    workspaceRoot: root,
    hasWorkspace: options.hasWorkspace,
    model: "mock",
    provider,
    tools: defaultToolRegistry(() => [], { memory: true }),
    memoryDir,
    memoryNotes: options.notes,
    permissionMode: options.mode ?? "DEFAULT",
    onApprovalNeeded: async (c) => {
      asked.push(c.name);
      return { approved: options.approve ?? true };
    },
  });
  const events: AgentEvent[] = [];
  for await (const e of session.run(options.task ?? "please remember that I prefer tabs")) events.push(e);
  return { provider, session, events, asked };
}

console.log("permission:");
for (const mode of ["DEFAULT", "ACCEPT_EDITS", "AUTO_SAFE"] as PermissionMode[]) {
  check(`remember always asks in ${mode}`, new PermissionEngine(mode).evaluate({ id: "1", name: "remember", arguments: { fact: "x" } }, rememberTool.permission, root) === "ASK");
}
check("remember is denied in plan mode", new PermissionEngine("PLAN").evaluate({ id: "1", name: "remember", arguments: { fact: "x" } }, rememberTool.permission, root) === "DENY");
check("the tool is not offered by default", defaultToolRegistry().get("remember") === undefined);
check("the tool is offered when asked for", defaultToolRegistry(() => [], { memory: true }).get("remember") !== undefined);

console.log("saving through the agent:");
{
  const r = await run([call("c1", "remember", { fact: "prefers tabs", scope: "project" }), final("Noted.")], { mode: "ACCEPT_EDITS" });
  check("the person was asked even in ACCEPT_EDITS", r.asked.includes("remember"));
  check("the note was saved after approval", (await loadMemory(memoryDir, root)).project.includes("prefers tabs"));
}
{
  const before = (await loadMemory(memoryDir, root)).project.length;
  const r = await run([call("c1", "remember", { fact: "something the person refused" }), final("ok")], { approve: false });
  check("a refused note is not saved", (await loadMemory(memoryDir, root)).project.length === before && r.asked.includes("remember"));
}
{
  const r = await run([call("c1", "remember", { fact: "a user level preference", scope: "user" }), final("ok")]);
  const m = await loadMemory(memoryDir, root);
  check("a user note goes in the user group", m.user.includes("a user level preference") && r.events.some((e) => e.type === "tool.result" && e.result.ok));
}
{
  const r = await run([call("c1", "remember", { fact: "no folder chosen note" }), final("ok")], { hasWorkspace: false });
  check("with no chosen folder, a project note goes to the user group", (await loadMemory(memoryDir, root)).user.includes("no folder chosen note") && r.events.length > 0);
}
{
  const r = await run([call("c1", "remember", { fact: "key is sk-abcdefghijklmnopqrstuvwxyz0123456789" }), final("ok")]);
  const result = r.events.find((e) => e.type === "tool.result");
  check("a secret is refused with a reason the model can read", result?.type === "tool.result" && result.result.ok === false && /secret/i.test(String(result.result.error)));
}

console.log("notes in the prompt:");
{
  const m = await loadMemory(memoryDir, root);
  const notes = formatMemoryForPrompt(m);
  const r = await run([final("hello")], { notes, task: "hi" });
  const system = r.provider.receivedRequests[0]!.messages[0]!;
  check("a new session starts with the saved notes in its system prompt", system.role === "system" && String(system.content).includes("prefers tabs"));
  check("the notes say they never override the rules", /never override/i.test(String(system.content)));
  const none = await run([final("hello")], { notes: null, task: "hi" });
  check("with no notes the system prompt holds no memory block", !String(none.provider.receivedRequests[0]!.messages[0]!.content).includes(MEMORY_START));
  r.session.setMemoryNotes(formatMemoryForPrompt({ user: [], project: ["another project's note"] }));
  const again = new MockProvider([final("x")]);
  void again;
  const history = r.session.getMessages();
  const sys = String(history[0]!.content);
  check("moving to another project swaps the project notes", sys.includes("another project's note") && !sys.includes("prefers tabs"));
  r.session.setMemoryNotes(null);
  check("clearing removes the memory block", !String(r.session.getMessages()[0]!.content).includes(MEMORY_START));
}
{
  // A resumed session keeps its old system prompt: the notes must be refreshed, not doubled.
  const first = await run([final("hello")], { notes: formatMemoryForPrompt({ user: ["old note"], project: [] }), task: "hi" });
  const saved = first.session.getMessages();
  const provider = new MockProvider([final("again")]);
  const resumed = new AgentSession({
    workspaceRoot: root,
    model: "mock",
    provider,
    tools: defaultToolRegistry(),
    permissionMode: "DEFAULT",
    initialMessages: saved,
    memoryNotes: formatMemoryForPrompt({ user: ["new note"], project: [] }),
  });
  for await (const _ of resumed.run("hi again")) void _;
  const sys = String(provider.receivedRequests[0]!.messages[0]!.content);
  check("a resumed session shows the new note", sys.includes("new note"));
  check("a resumed session drops the old note", !sys.includes("old note"));
  check("a resumed session has one memory block", sys.split(MEMORY_START).length === 2);
}

await fs.rm(base, { recursive: true, force: true });
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
