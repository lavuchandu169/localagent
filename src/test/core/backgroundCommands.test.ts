import os from "node:os";
import { BackgroundCommands } from "../../backgroundCommands.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { AgentSession } from "../../agent.js";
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const cwd = os.tmpdir();
const SERVER = `node -e "console.log('ready'); setInterval(function(){}, 1000)"`;

console.log("BackgroundCommands:");
{
  const bg = new BackgroundCommands();
  const started = bg.start(SERVER, cwd);
  check("a command starts and returns an id at once", started.ok && started.id === "bg1");
  const first = await bg.read("bg1", { waitMs: 5000 });
  check("the first read shows what it printed, and that it still runs", first?.status === "running" && first.output.includes("ready"));
  const second = await bg.read("bg1");
  check("a second read shows only what is new (nothing)", second?.output === "" && second.status === "running");
  bg.stop("bg1");
  await sleep(300);
  check("stop ends it", (await bg.read("bg1"))?.status === "stopped");
  check("an unknown id gives null", (await bg.read("nope")) === null && bg.stop("nope") === false);
}
{
  const bg = new BackgroundCommands();
  bg.start(`node -e "console.log('a'); setTimeout(function(){ console.log('b') }, 400); setTimeout(function(){}, 800)"`, cwd);
  let all = "";
  for (let i = 0; i < 6; i++) all += (await bg.read("bg1", { waitMs: 1000 }))?.output ?? "";
  check("output arrives in pieces with nothing repeated or lost", all.replace(/\r/g, "") === "a\nb\n");
  bg.stopAll();
}
{
  const bg = new BackgroundCommands();
  bg.start(`node -e "console.log('x'); process.exit(3)"`, cwd);
  await sleep(1500);
  const done = await bg.read("bg1");
  check("a command that ends reports its exit code", done?.status === "exited" && done.exitCode === 3 && done.output.includes("x"));
}
{
  // Everything the command started is stopped, not only the shell.
  const bg = new BackgroundCommands();
  bg.start(`node -e "var c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(function(){}, 1000)'], { stdio: 'ignore' }); console.log('GC:' + c.pid); setInterval(function(){}, 1000)"`, cwd);
  const out = await bg.read("bg1", { waitMs: 5000 });
  const pid = Number(/GC:(\d+)/.exec(out?.output ?? "")?.[1]);
  check("the helper process it started is running", pid > 0 && alive(pid));
  bg.stop("bg1");
  await sleep(1500);
  check("stop also ends the processes the command started", pid > 0 && !alive(pid));
}
{
  const bg = new BackgroundCommands();
  for (let i = 0; i < 3; i++) bg.start(SERVER, cwd);
  const fourth = bg.start(SERVER, cwd);
  check("only three run at once", !fourth.ok && fourth.error.includes("3 background commands"));
  bg.stop("bg1");
  await sleep(300);
  check("a stopped one frees a place", bg.start(SERVER, cwd).ok);
  bg.stopAll();
}
{
  const bg = new BackgroundCommands();
  bg.start(`node -e "var s = ''; for (var i = 0; i < 60000; i++) s += 'line number ' + i + '\\n'; process.stdout.write(s); console.log('END-MARKER'); setInterval(function(){}, 1000)"`, cwd);
  await sleep(2500);
  const big = await bg.read("bg1", { maxChars: 2000 });
  check("a flood of output is cut to the newest part and says how much was not shown", !!big && big.output.length <= 2000 && big.output.includes("END-MARKER") && big.notShown > 100_000);
  bg.stopAll();
}
{
  const bg = new BackgroundCommands();
  bg.start(`node -e "console.log('key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'); setInterval(function(){}, 1000)"`, cwd);
  const out = await bg.read("bg1", { waitMs: 5000 });
  check("secret-looking text in the output is redacted", !!out && !out.output.includes("abcdefghijklmnopqrstuvwxyz0123456789"));
  bg.stopAll();
}
{
  // A secret printed in two pieces must not be shown in two unredacted pieces.
  const bg = new BackgroundCommands();
  bg.start(`node -e "process.stdout.write('token sk-ant-api03-abcdefghij'); setTimeout(function(){ console.log('klmnopqrstuvwxyz0123456789'); }, 700); setInterval(function(){}, 1000)"`, cwd);
  await sleep(300);
  const a = await bg.read("bg1");
  const b = await bg.read("bg1", { waitMs: 3000 });
  const both = (a?.output ?? "") + (b?.output ?? "");
  check("a secret split across two reads is not shown in pieces", !both.includes("abcdefghij") && !both.includes("klmnopqrstuv"));
  bg.stopAll();
}
{
  const bg = new BackgroundCommands();
  bg.start(SERVER, cwd);
  bg.start(SERVER, cwd);
  const pids = bg.list().length;
  bg.stopAll();
  await sleep(500);
  check("stopAll ends every running command", pids === 2 && bg.list().every((e) => e.status === "stopped"));
}

console.log("\nTools:");
{
  const names = (options: object) => defaultToolRegistry(undefined, options).toSchema().map((t: any) => t.name);
  check("with the option, the model also gets command_output and stop_command", ["command_output", "stop_command"].every((n) => names({ background: true }).includes(n)));
  check("without it, neither tool is offered (small models)", !names({}).includes("command_output") && !names({}).includes("stop_command"));
  const schema = (options: object) => (defaultToolRegistry(undefined, options).toSchema() as any[]).find((t) => t.name === "run_command");
  check("run_command has a background option only with the option on", JSON.stringify(schema({ background: true })).includes("background") && !JSON.stringify(schema({})).includes("background"));
}

console.log("\nIn a session:");
{
  const run = async (provider: MockProvider, tools = defaultToolRegistry(undefined, { background: true })) => {
    const session = new AgentSession({ workspaceRoot: cwd, model: "mock", provider, tools, permissionMode: "DEFAULT", onApprovalNeeded: async () => ({ approved: true }) });
    const events: AgentEvent[] = [];
    for await (const e of session.run("start the server")) events.push(e);
    return { session, events };
  };
  const call = (id: string, name: string, args: Record<string, unknown>): ChatResponse => ({ turn: { type: "tool_calls", toolCalls: [{ id, name, arguments: args }] } });
  const { session, events } = await run(
    new MockProvider([call("c1", "run_command", { command: SERVER, background: true }), call("c2", "command_output", { id: "bg1", wait_ms: 4000 }), { turn: { type: "final", content: "Server is up." } }])
  );
  const results = events.filter((e) => e.type === "tool.result") as any[];
  check("the model starts a server and reads its output in one task", results[0]?.result.ok && results[0].result.output.id === "bg1" && results[1]?.result.output.output.includes("ready"));
  const bg = (session as any).background as BackgroundCommands;
  check("the server keeps running after the task ends", bg.list()[0]?.status === "running");
  session.cancel();
  await sleep(500);
  check("cancelling the session stops it", bg.list()[0]?.status === "stopped");

  const badge = events.filter((e) => e.type === "background") as any[];
  check("the window is told a command is running, once, right after it starts", badge.length >= 1 && badge[0].running.length === 1 && badge[0].running[0].id === "bg1" && badge.length === 1);
  const after = await run(
    new MockProvider([call("c1", "run_command", { command: SERVER, background: true }), call("c2", "stop_command", { id: "bg1" }), { turn: { type: "final", content: "Stopped." } }])
  );
  const seq = (after.events.filter((e) => e.type === "background") as any[]).map((e) => e.running.length);
  check("after stop_command, the window is told that none run", seq.join() === "1,0");

  // A command that ends by itself while the model is still working: the last reading, at the end of the task, says none run.
  class SlowFinalProvider extends MockProvider {
    private calls = 0;
    override async chat(request: Parameters<MockProvider["chat"]>[0]) {
      if (++this.calls === 2) await sleep(1500);
      return super.chat(request);
    }
  }
  const ended = await run(new SlowFinalProvider([call("c1", "run_command", { command: `node -e "setTimeout(function(){}, 300)"`, background: true }), { turn: { type: "final", content: "Started it." } }]));
  const endedSeq = (ended.events.filter((e) => e.type === "background") as any[]).map((e) => e.running.length);
  check("a command that ends by itself is cleared from the badge when the task ends", endedSeq.join() === "1,0");

  // A model that is not offered the option cannot start one, even if it asks.
  const plain = await run(new MockProvider([call("c1", "run_command", { command: `node -e "console.log('done')"`, background: true }), { turn: { type: "final", content: "ok" } }]), defaultToolRegistry(undefined, {}));
  const plainResult = (plain.events.find((e) => e.type === "tool.result") as any)?.result;
  check("without the option, a background request just runs normally and waits", plainResult?.ok && plainResult.output.stdout.includes("done") && (plain.session as any).background.list().length === 0);
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
