import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { AgentSession, SUBAGENT_SYSTEM_PROMPT, MAX_DELEGATIONS_PER_TASK } from "../../agent.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider, type MockScriptEntry } from "../../providers/mockProvider.js";
import { BUILTIN_ROLES, loadAgentRoles, MAX_ROLE_CHARS } from "../../agentRoles.js";
import type { AgentEvent } from "../../types.js";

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

const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-roles-"));
const warn = console.warn;
try {
  const agentsDir = path.join(base, "agents");
  const root = path.join(base, "ws");
  await fs.mkdir(agentsDir, { recursive: true });
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");

  console.log("Loading roles:");
  console.warn = () => {};
  check("with no folder, only the built-in roles exist", (await loadAgentRoles(undefined)).map((r) => r.name).join() === BUILTIN_ROLES.map((r) => r.name).join());
  check("a folder that does not exist gives the built-in roles", (await loadAgentRoles(path.join(base, "none"))).length === BUILTIN_ROLES.length);
  await fs.writeFile(path.join(agentsDir, "tester.md"), "# Finds missing tests\nList the tests this code needs.\n");
  await fs.writeFile(path.join(agentsDir, "Bad Name.md"), "x\n");
  await fs.writeFile(path.join(agentsDir, "empty.md"), "   \n");
  await fs.writeFile(path.join(agentsDir, "huge.md"), "x".repeat(MAX_ROLE_CHARS + 1));
  await fs.writeFile(path.join(agentsDir, "notes.txt"), "not a role\n");
  await fs.symlink(path.join(root, "a.ts"), path.join(agentsDir, "linked.md")).catch(() => {});
  await fs.writeFile(path.join(agentsDir, "reviewer.md"), "My own reviewer brief.\n");
  const roles = await loadAgentRoles(agentsDir);
  const names = roles.map((r) => r.name);
  console.warn = warn;
  check("an own role is loaded", names.includes("tester"));
  check("its description is the first line, without the #", roles.find((r) => r.name === "tester")?.description === "Finds missing tests");
  check("a bad name, an empty file, a huge file, a non-Markdown file and a symlink are skipped", !names.some((n) => ["bad name", "Bad Name", "empty", "huge", "notes", "linked"].includes(n)));
  check("an own role with a built-in name replaces the built-in", roles.find((r) => r.name === "reviewer")?.brief === "My own reviewer brief." && roles.find((r) => r.name === "reviewer")?.builtin === false);
  check("the other built-in role is still there", names.includes("planner"));

  console.warn = () => {};
  async function run(script: MockScriptEntry[]) {
    const provider = new MockProvider(script);
    const session = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(() => [], { delegate: true }), permissionMode: "DEFAULT", agentsDir });
    const events: AgentEvent[] = [];
    for await (const e of session.run("plan it")) events.push(e);
    return { provider, session, events };
  }

  console.log("\nA helper with a role:");
  {
    const r = await run([call("d1", "delegate_task", { task: "Plan a rename of a.", role: "planner" }), final("1. Edit a.ts."), final("Done.")]);
    const sys = String(r.provider.receivedRequests[1]!.messages[0]?.content);
    check("the helper's instructions start with the base research instructions", sys.startsWith(SUBAGENT_SYSTEM_PROMPT));
    check("the role's brief follows", sys.includes("Your role is planner"));
    check("the instructions say a role gives no extra tools", sys.includes("does not give you more tools"));
    const tools = (r.provider.receivedRequests[1]!.tools ?? []).map((t) => t.name);
    check("a role does not add tools: the helper is still read-only", tools.length === 5 && !tools.includes("edit_file") && !tools.includes("run_command"));
    check("the helper's answer comes back", r.session.getMessages().some((m) => m.role === "tool" && m.content.includes("1. Edit a.ts.")));
  }
  {
    const r = await run([call("d1", "delegate_task", { task: "Check tests.", role: "TESTER" }), final("Needs a test for a."), final("Done.")]);
    check("an own role is used, and the name is not case sensitive", String(r.provider.receivedRequests[1]!.messages[0]?.content).includes("List the tests this code needs."));
  }
  {
    const r = await run([call("d1", "delegate_task", { task: "x", role: "ceo" }), final("ok")]);
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("an unknown role is refused and lists the real roles", !!reply && /no role .{0,2}ceo/.test(reply.content) && reply.content.includes("planner") && reply.content.includes("tester"));
    check("a refused role starts no helper", r.provider.receivedRequests.length === 2);
  }
  {
    const script: MockScriptEntry[] = [];
    for (let i = 0; i < MAX_DELEGATIONS_PER_TASK + 1; i++) script.push(call(`d${i}`, "delegate_task", { task: "q", role: "ghost" }));
    script.push(final("ok"));
    const r = await run(script);
    const replies = r.session.getMessages().filter((m) => m.role === "tool").map((m) => m.content);
    check("wrong role names do not use up the helper limit", replies.every((c) => /no role .{0,2}ghost/.test(c)) && !replies.some((c) => c.includes("limit of")));
  }
  {
    const r = await run([call("d1", "delegate_task", { task: "Find a.", role: "" }), final("a is 1."), final("Done.")]);
    check("an empty role means a plain helper", String(r.provider.receivedRequests[1]!.messages[0]?.content) === SUBAGENT_SYSTEM_PROMPT);
  }
} finally {
  console.warn = warn;
  await fs.rm(base, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
