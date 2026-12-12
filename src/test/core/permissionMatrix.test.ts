import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { PermissionEngine, namesProtectedPath } from "../../permissions.js";
import { AgentSession } from "../../agent.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider } from "../../providers/mockProvider.js";
import type { AgentEvent, ChatResponse, PermissionMode, ToolCall } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: "c1", name, arguments: args });
const MODES: PermissionMode[] = ["PLAN", "DEFAULT", "ACCEPT_EDITS", "AUTO_SAFE"];

console.log("A safe-looking command that names a protected file asks, in every mode (it printed a database password):");
{
  for (const mode of MODES.filter((m) => m !== "PLAN")) {
    const engine = new PermissionEngine(mode);
    const decide = (command: string) => engine.evaluate(call("run_command", { command }), "EXECUTE", os.tmpdir());
    check(`${mode}: cat .env asks`, decide("cat .env") === "ASK");
    check(`${mode}: cat of a key, a .env.local and .git/config ask`, decide("cat id_rsa") === "ASK" && decide("cat config/.env.local") === "ASK" && decide("cat .git/config") === "ASK");
    check(`${mode}: a quoted name asks`, decide('cat ".env"') === "ASK" && decide("cat '.env'") === "ASK");
    check(`${mode}: an ordinary file still runs`, decide("cat package.json") === "ALLOW" && decide("ls") === "ALLOW" && decide("git status") === "ALLOW");
  }
  const e = new PermissionEngine("AUTO_SAFE");
  const asks = (command: string) => e.evaluate(call("run_command", { command }), "EXECUTE", os.tmpdir()) === "ASK";
  check("a wildcard that can expand to .env asks", asks("cat .e*") && asks("cat .en?") && asks("cat .en[v]") && asks("cat .e[n]v"));
  check("a quote or backslash inside the word asks", asks('cat .e""nv') && asks("cat .e''nv") && asks("cat .\\env"));
  check("the bare .git and .ssh folders ask", asks("ls .git") && asks("ls .ssh") && asks("ls .aws"));
  check("a name that only starts like a protected one does not", !asks("cat .gitignore") && !asks("cat .envrc.md") && !asks("ls src"));
  check("a file whose name only contains 'env' is not protected", !namesProtectedPath("cat environment.md") && !namesProtectedPath("cat src/envelope.ts"));
}

console.log("\nDeleting a whole folder asks in every mode that can write:");
{
  for (const mode of MODES) {
    const engine = new PermissionEngine(mode);
    const recursive = engine.evaluate(call("delete_file", { path: "src", recursive: true }), "WRITE", os.tmpdir());
    const single = engine.evaluate(call("delete_file", { path: "old.txt" }), "WRITE", os.tmpdir());
    if (mode === "PLAN") check("PLAN: both are denied", recursive === "DENY" && single === "DENY");
    else check(`${mode}: a recursive delete asks`, recursive === "ASK");
    if (mode === "ACCEPT_EDITS" || mode === "AUTO_SAFE") check(`${mode}: deleting one file is still automatic`, single === "ALLOW");
  }
  check("a string 'true' asks too, because delete_file treats it as recursive", new PermissionEngine("AUTO_SAFE").evaluate(call("delete_file", { path: "src", recursive: "true" }), "WRITE", os.tmpdir()) === "ASK");
  check("recursive: false does not ask more than a plain delete", new PermissionEngine("AUTO_SAFE").evaluate(call("delete_file", { path: "a.txt", recursive: false }), "WRITE", os.tmpdir()) === "ALLOW");
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-permmatrix-"));
const outside = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-permmatrix-out-"));
try {
  const ws = path.join(root, "ws");
  await fs.mkdir(path.join(ws, "keep"), { recursive: true });
  await fs.mkdir(path.join(ws, "plain", "deep"), { recursive: true });
  await fs.mkdir(path.join(ws, "withenv"));
  await fs.mkdir(path.join(ws, "withgit", ".git"), { recursive: true });
  await fs.mkdir(path.join(ws, ".git"));
  await fs.writeFile(path.join(ws, ".env"), "SECRET=1");
  await fs.writeFile(path.join(ws, "withenv", ".env"), "SECRET=1");
  await fs.writeFile(path.join(ws, "withgit", ".git", "config"), "x");
  await fs.writeFile(path.join(ws, ".git", "config"), "x");
  await fs.writeFile(path.join(ws, "plain", "deep", "a.txt"), "a");
  await fs.writeFile(path.join(ws, "doc.txt"), "topsecret");
  await fs.writeFile(path.join(outside, "o.txt"), "outside");
  await fs.symlink(outside, path.join(ws, "plain", "link"));

  const run = async (name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const script: ChatResponse[] = [{ turn: { type: "tool_calls", toolCalls: [{ id: "c1", name, arguments: args }] } }, { turn: { type: "final", content: "ok" } }];
    const s = new AgentSession({ workspaceRoot: ws, model: "mock", provider: new MockProvider(script), tools: defaultToolRegistry(undefined, { codeSearch: true }), permissionMode: "AUTO_SAFE", getHooks: async () => [], onApprovalNeeded: async () => ({ approved: true }), ...extra });
    const events: AgentEvent[] = [];
    for await (const e of s.run("probe")) events.push(e);
    const result = events.find((e) => e.type === "tool.result" && e.call.name === name) as any;
    // A refused call has no result event: the refusal is the tool message the model gets.
    const message = s.getMessages().find((m) => m.role === "tool" && m.name === name);
    const sent = message ? JSON.parse(message.content) : null;
    return { ok: !!result?.result?.ok, error: String(result?.result?.error ?? sent?.error ?? "") };
  };

  console.log("\ndelete_file with recursive: true keeps what it keeps for one file:");
  {
    const rootDelete = await run("delete_file", { path: ".", recursive: true });
    check("the workspace folder itself is refused", !rootDelete.ok && rootDelete.error.includes("workspace folder itself"));
    check("the workspace is still there with its files", await fs.stat(path.join(ws, "doc.txt")).then(() => true, () => false));
    const dotGit = await run("delete_file", { path: "withgit", recursive: true });
    check("a folder that holds .git is refused", !dotGit.ok && dotGit.error.includes("protected") && (await fs.stat(path.join(ws, "withgit", ".git", "config")).then(() => true, () => false)));
    const withEnv = await run("delete_file", { path: "withenv", recursive: true });
    check("a folder that holds a .env file is refused", !withEnv.ok && withEnv.error.includes("withenv/.env") && (await fs.stat(path.join(ws, "withenv", ".env")).then(() => true, () => false)));
    const viaLink = await run("delete_file", { path: "plain/link", recursive: true });
    check("a link out of the workspace is refused and the outside file stays", !viaLink.ok && (await fs.stat(path.join(outside, "o.txt")).then(() => true, () => false)));
    const plain = await run("delete_file", { path: "plain", recursive: true });
    check("an ordinary folder is deleted, and the link's target is not followed", plain.ok && !(await fs.stat(path.join(ws, "plain")).then(() => true, () => false)) && (await fs.stat(path.join(outside, "o.txt")).then(() => true, () => false)));
  }

  console.log("\nA link inside the workspace that points at a protected file:");
  {
    await fs.symlink(path.join(ws, ".env"), path.join(ws, "notes.txt"));
    const e = new PermissionEngine("AUTO_SAFE");
    check("a quoted name of the link asks too", e.evaluate(call("run_command", { command: "cat 'notes.txt'" }), "EXECUTE", ws) === "ASK" && e.evaluate(call("run_command", { command: 'cat "notes.txt"' }), "EXECUTE", ws) === "ASK");
    check("a quoted name of a link out of the workspace asks too", (await fs.symlink(outside, path.join(ws, "out-link")).then(() => true, () => false)) && e.evaluate(call("run_command", { command: "cat 'out-link/o.txt'" }), "EXECUTE", ws) === "ASK");
    check("cat of the link asks, cat of a plain file does not", e.evaluate(call("run_command", { command: "cat notes.txt" }), "EXECUTE", ws) === "ASK" && e.evaluate(call("run_command", { command: "cat doc.txt" }), "EXECUTE", ws) === "ALLOW");
  }

  console.log("\nWith no folder open, no tool reads files (the workspace is then the home folder):");
  {
    for (const [name, args] of [["read_file", { path: "doc.txt" }], ["list_directory", { path: "." }], ["grep", { pattern: "topsecret" }], ["find_files", { pattern: "*.txt" }], ["search_code", { query: "secret" }]] as const) {
      const r = await run(name, { ...args }, { hasWorkspace: false });
      check(`${name} is refused and says to choose a folder`, !r.ok && r.error.includes("No folder is open"));
    }
    const named = await (async () => {
      const s = new AgentSession({ workspaceRoot: ws, hasWorkspace: false, model: "mock", provider: new MockProvider([{ turn: { type: "final", content: "ok" } }]), tools: defaultToolRegistry(), permissionMode: "AUTO_SAFE", getHooks: async () => [] });
      const events: AgentEvent[] = [];
      for await (const e of s.run("what does doc.txt say?")) events.push(e);
      return events.some((e) => e.type === "tool.start");
    })();
    check("a file named in the task is not read for the person either", !named);
    const withFolder = await run("read_file", { path: "doc.txt" });
    check("with a folder open the same read works", withFolder.ok);
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
