import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { AgentSession, MAX_DELEGATIONS_PER_TASK, SUBAGENT_WORKER_PROMPT } from "../../agent.js";
import { defaultToolRegistry, workerToolRegistry } from "../../toolRegistry.js";
import { MockProvider, type MockScriptEntry } from "../../providers/mockProvider.js";
import { delegateTasksTool, delegateWorkTool } from "../../tools/delegateTask.js";
import { summarizeToolCall } from "../../electron/renderer/toolSummary.js";
import type { AgentEvent, PermissionMode, ToolCall } from "../../types.js";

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

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-helperwork-"));
try {
  await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n");

  async function run(script: MockScriptEntry[], mode: PermissionMode, approve: (c: ToolCall) => boolean = () => true) {
    const provider = new MockProvider(script);
    const asked: ToolCall[] = [];
    const session = new AgentSession({
      workspaceRoot: root,
      model: "mock",
      provider,
      tools: defaultToolRegistry(() => [], { delegate: true }),
      permissionMode: mode,
      onApprovalNeeded: async (c) => {
        asked.push(c);
        return { approved: approve(c) };
      },
    });
    const events: AgentEvent[] = [];
    for await (const e of session.run("do the work")) events.push(e);
    return { provider, session, events, asked };
  }

  console.log("Registries:");
  check("the three delegate tools come with the delegate option", ["delegate_task", "delegate_tasks", "delegate_work"].every((n) => defaultToolRegistry(() => [], { delegate: true }).get(n) !== undefined));
  check("none of them is offered by default", ["delegate_task", "delegate_tasks", "delegate_work"].every((n) => defaultToolRegistry().get(n) === undefined));
  const workerTools = workerToolRegistry().availableTools().map((t) => t.name).sort().join();
  check("a worker has read, search, edit, delete and run, and nothing else", workerTools === "delete_file,edit_file,find_files,grep,list_directory,read_file,run_command,search_code");
  check("delegate_work is a WRITE tool", delegateWorkTool.permission === "WRITE");
  check("delegate_tasks is read-only", delegateTasksTool.permission === "READ");
  check("a delegate_tasks call reads as a count", summarizeToolCall("delegate_tasks", { tasks: [{ task: "a" }, { task: "b" }] }, false) === "Researching in parallel 2 questions");

  console.log("\ndelegate_tasks (parallel research):");
  {
    const empty = await delegateTasksTool.execute({ tasks: [] }, { workspaceRoot: root, log: () => {}, runSubagent: async () => ({ ok: true, text: "x", toolCalls: 0 }) });
    check("an empty list is refused", empty.ok === false);
    const many = await delegateTasksTool.execute({ tasks: [{ task: "1" }, { task: "2" }, { task: "3" }, { task: "4" }] }, { workspaceRoot: root, log: () => {}, runSubagent: async () => ({ ok: true, text: "x", toolCalls: 0 }) });
    check("more than 3 is refused", many.ok === false);
    let active = 0;
    let peak = 0;
    const ctx = {
      workspaceRoot: root,
      log: () => {},
      runSubagent: async (task: string) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        return { ok: true as const, text: `answer to ${task}`, toolCalls: 1 };
      },
    };
    const r = await delegateTasksTool.execute({ tasks: [{ task: "q1" }, { task: "q2" }, { task: "q3" }] }, ctx);
    const results = (r.output as { results: { findings?: string }[] }).results;
    check("the helpers run at the same time", peak === 3);
    check("results come back in the order asked", results.map((x) => x.findings).join("|") === "answer to q1|answer to q2|answer to q3");
    const mixed = await delegateTasksTool.execute({ tasks: [{ task: "ok" }, { task: "  " }] }, ctx);
    const m = (mixed.output as { results: { findings?: string; error?: string }[] }).results;
    check("one bad item does not spoil the others", m[0]!.findings === "answer to ok" && !!m[1]!.error);
  }
  {
    const r = await run(
      [
        call("d1", "delegate_tasks", { tasks: [{ task: "Q one" }, { task: "Q two" }] }),
        final("answer one"),
        final("answer two"),
        final("Both done."),
      ],
      "DEFAULT"
    );
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("through the agent: both answers come back in one tool result", !!reply && reply.content.includes("answer one") && reply.content.includes("answer two"));
    check("it needs no approval", r.asked.length === 0);
  }
  {
    const script: MockScriptEntry[] = [call("d1", "delegate_tasks", { tasks: [1, 2, 3, 4].map((i) => ({ task: `q${i}` })) }), final("ok")];
    const r = await run(script, "DEFAULT");
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("a list of 4 is refused", !!reply && /most at one time/.test(reply.content));
  }

  console.log("\ndelegate_work (a helper that may change files):");
  {
    const r = await run(
      [
        call("d1", "delegate_work", { task: "Create b.ts exporting b." }),
        call("w1", "edit_file", { path: "b.ts", content: "export const b = 2;\n" }),
        final("Created b.ts."),
        final("The helper made b.ts."),
      ],
      "DEFAULT"
    );
    const helperRequest = r.provider.receivedRequests[1]!;
    check("the helper starts from the worker instructions and the task only", helperRequest.messages[0]?.content === SUBAGENT_WORKER_PROMPT && helperRequest.messages.some((m) => m.role === "user" && m.content === "Create b.ts exporting b."));
    const tools = (helperRequest.tools ?? []).map((t) => t.name);
    check("the helper has the edit tools but cannot delegate, remember or fetch", tools.includes("edit_file") && tools.includes("run_command") && !tools.some((n) => n.startsWith("delegate")) && !tools.includes("remember") && !tools.includes("fetch_url"));
    check("starting the helper asked first", r.asked.some((c) => c.name === "delegate_work"));
    const helperAsk = r.asked.find((c) => c.name === "edit_file");
    check("the helper's edit asked too, under a prefixed id", !!helperAsk && /^helper1:/.test(helperAsk.id));
    check("the edit happened after approval", (await fs.readFile(path.join(root, "b.ts"), "utf8")) === "export const b = 2;\n");
    const request = r.events.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
    check("the approval request reached the main event stream, marked as a helper's", !!request && request.type === "permission.request" && request.helper === true && request.call.id === helperAsk?.id);
    check("the request came before the edit's result", r.events.findIndex((e) => e.type === "permission.request" && e.call.name === "edit_file") < r.events.findIndex((e) => e.type === "tool.result" && e.call.name === "edit_file"));
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("the summary and the changed file list come back", !!reply && reply.content.includes("Created b.ts.") && reply.content.includes("b.ts") && reply.content.includes("changedFiles"));
    check("the helper's own steps stay out of the main conversation", !r.session.getMessages().some((m) => m.tool_call_id === "w1"));
  }
  {
    await fs.rm(path.join(root, "c.ts"), { force: true });
    const r = await run(
      [call("d1", "delegate_work", { task: "Create c.ts." }), call("w1", "edit_file", { path: "c.ts", content: "x\n" }), final("Tried."), final("The helper was refused.")],
      "DEFAULT",
      (c) => c.name !== "edit_file"
    );
    check("a rejected helper edit leaves no file", !(await fs.stat(path.join(root, "c.ts")).then(() => true, () => false)));
    check("the helper is told it was rejected", r.provider.receivedRequests[2]!.messages.some((m) => m.role === "tool" && m.content.includes("rejected")));
  }
  {
    await fs.rm(path.join(root, "d.ts"), { force: true });
    const r = await run([call("d1", "delegate_work", { task: "Create d.ts." }), final("unreachable")], "PLAN");
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("plan mode: starting a worker is refused", !!reply && /denied|Plan mode/i.test(reply.content));
    check("plan mode: no helper ran", r.provider.receivedRequests.length === 2);
    check("plan mode: nothing was written", !(await fs.stat(path.join(root, "d.ts")).then(() => true, () => false)));
  }
  {
    await fs.rm(path.join(root, "e.ts"), { force: true });
    const r = await run(
      [call("d1", "delegate_work", { task: "Create e.ts." }), call("w1", "edit_file", { path: "e.ts", content: "e\n" }), final("Done e."), final("ok")],
      "ACCEPT_EDITS"
    );
    check("accept-edits mode: starting a worker does not ask", !r.asked.some((c) => c.name === "delegate_work"));
    check("accept-edits mode: the helper's new-file edit asks, as the main agent's would", r.asked.length === 1 && r.asked[0]!.name === "edit_file" && /^helper1:/.test(r.asked[0]!.id));
    check("accept-edits mode: the approved edit was written", (await fs.readFile(path.join(root, "e.ts"), "utf8")) === "e\n");
  }
  {
    const r = await run(
      [call("d1", "delegate_work", { task: "Escape.", role: "ghost" }), final("ok")],
      "ACCEPT_EDITS"
    );
    const reply = r.session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "d1");
    check("an unknown role is refused for a worker too", !!reply && /no role .{0,2}ghost/.test(reply.content));
  }
  {
    const script: MockScriptEntry[] = [];
    for (let i = 0; i < MAX_DELEGATIONS_PER_TASK + 1; i++) {
      script.push(call(`d${i}`, "delegate_work", { task: `job ${i}` }), final(`done ${i}`));
    }
    script.push(final("end"));
    const r = await run(script, "ACCEPT_EDITS");
    const replies = r.session.getMessages().filter((m) => m.role === "tool" && m.name === "delegate_work").map((m) => m.content);
    check("workers share the per-task limit with the other helpers", replies.length === MAX_DELEGATIONS_PER_TASK + 1 && /limit of/.test(replies[replies.length - 1]!));
  }
  console.log("\nA mode change while a helper works:");
  {
    await fs.rm(path.join(root, "m1.ts"), { force: true });
    await fs.rm(path.join(root, "m2.ts"), { force: true });
    const provider = new MockProvider([
      call("d1", "delegate_work", { task: "Create m1.ts then m2.ts." }),
      call("w1", "edit_file", { path: "m1.ts", content: "1\n" }),
      call("w2", "edit_file", { path: "m2.ts", content: "2\n" }),
      final("Tried both."),
      final("ok"),
    ]);
    const session: AgentSession = new AgentSession({
      workspaceRoot: root,
      model: "mock",
      provider,
      tools: defaultToolRegistry(() => [], { delegate: true }),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async (c) => {
        // The person approves the first edit, then switches to plan mode while the helper is still running.
        if (c.name === "edit_file") session.setPermissionMode("PLAN");
        return { approved: true };
      },
    });
    for await (const _ of session.run("go")) void _;
    check("the edit approved before the switch was written", await fs.stat(path.join(root, "m1.ts")).then(() => true, () => false));
    check("the next edit by the same helper is refused after the switch to plan mode", !(await fs.stat(path.join(root, "m2.ts")).then(() => true, () => false)));
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
