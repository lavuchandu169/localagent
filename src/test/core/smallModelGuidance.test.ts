import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { importCandidates, isTestFile } from "../../testImports.js";
import { AgentSession, emptyReplyNudge, announcesActionWithoutDoingIt, endsWithUnrunToolCall, partialReadReminder, ANNOUNCED_ACTION_NUDGE, refusesFileAccess, refusesCapability } from "../../agent.js";
import { asksWhatIsInFolder, asksAboutProject, overviewFilesIn } from "../../ungroundedPaths.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { MockProvider } from "../../providers/mockProvider.js";
import type { AgentEvent, ChatResponse } from "../../types.js";
import { smallModelEditWarning, DEFAULT_EMBEDDED_MODEL, EMBEDDED_MODELS } from "../../models.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    console.log(`  ok - ${name}`);
  } else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const final = (content: string): ChatResponse => ({ turn: { type: "final", content } });
const fence = "```";

console.log("isTestFile:");
check("names with .test. or .spec. are test files", isTestFile("test/math.test.js") && isTestFile("src/a/login.spec.ts"));
check("files in a test folder are test files", isTestFile("tests/helpers.js") && isTestFile("src/__tests__/a.ts") && isTestFile("test/setup.js"));
check("python and go test names are test files", isTestFile("pkg/test_math.py") && isTestFile("pkg/math_test.go"));
check("ordinary source files are not", !isTestFile("src/math.js") && !isTestFile("src/latest.js") && !isTestFile("src/contest/a.js"));

console.log("\nimportCandidates:");
{
  const cjs = importCandidates("test/math.test.js", 'const assert = require("node:assert");\nconst { sum } = require("../src/math.js");\n');
  check("a relative require is resolved from the test file's folder", cjs.length === 1 && cjs[0]![0] === "src/math.js");
  check("a package import is ignored", !cjs.flat().some((p) => p.includes("assert")));

  const esm = importCandidates("src/auth/login.test.ts", 'import { login } from "./login.js";\nimport helper from "../util";\nimport "./setup";\n');
  check("an import with a .js extension also tries the TypeScript file", esm[0]!.includes("src/auth/login.js") && esm[0]!.includes("src/auth/login.ts"));
  check("an import with no extension tries each extension and an index file", esm[1]!.includes("src/util.ts") && esm[1]!.includes("src/util/index.ts"));
  check("imports come in the order of the file", esm.length === 3 && esm[2]![0] === "src/auth/setup");

  check("an import that leaves the workspace is ignored", importCandidates("a.test.js", 'require("../outside.js")').length === 0);
  check("an import of another test file is ignored", importCandidates("test/a.test.js", 'require("./b.test.js")').length === 0);
}

console.log("\nendsWithUnrunToolCall:");
{
  const names = ["list_directory", "read_file"];
  check("a fenced call with no arguments is matched", endsWithUnrunToolCall('Let us start.\n\n```json\n{"name": "list_directory"}\n```', names));
  check("a bare call at the end is matched", endsWithUnrunToolCall('{"name": "read_file", "arguments": {}}', names));
  check("an answer with no JSON is not matched", !endsWithUnrunToolCall("The limit is 4 attempts.", names));
  check("JSON that names no tool is not matched", !endsWithUnrunToolCall('```json\n{"name": "Bob"}\n```', names));
}

console.log("\nannouncesActionWithoutDoingIt (endings seen with real models):");
{
  const yes = [
    "The closest file is login.test.js, but it is not an exact match.\n\nTo find the correct test file, I'll use the `find_files` function with the pattern `**/login.test.ts`.",
    "I apologize for the oversight. Let's read the rest of the file first.",
    "Now, let's call `edit_file` to update the file.",
    "The test is still failing. Let me check the implementation of the sum function in src/math.js.",
  ];
  check("a reply that ends with a step it will take is matched", yes.every(announcesActionWithoutDoingIt));
  const no = [
    "The retry limit is 4 attempts with a 250 ms base delay.",
    "I read the file and fixed the bug. The test passes now.",
    "First I will explain the design. The module has three parts: a parser, a planner and a runner. Each part is small.",
    "I can do that in two ways. Which one do you want me to use?",
    "Let me know if you want more detail.",
    "",
  ];
  check("an answer, a question to the user, or an offer is not matched", !no.some(announcesActionWithoutDoingIt));
}

console.log("\nrefusesFileAccess (a real 7B model said this and never called a tool):");
{
  const yes = [
    "I'm sorry, but I don't have access to your local file system or any specific directory on your machine.",
    "I can't access your files directly.",
    "I do not have access to the folder you named.",
    "Sorry, I am unable to browse your computer.",
    "I cannot read the files on your drive.",
  ];
  check("a refusal to reach the user's files is matched", yes.every(refusesFileAccess));
  const no = [
    "The folder holds app.py, README.md and a templates folder.",
    "I don't have access to the internet, but the file says the limit is 4.",
    "I can help with that. Which file do you mean?",
    "You do not have access to this folder, so the tool refused. Add it with /folders.",
    "",
  ];
  check("an answer, an offer or a different refusal is not matched", !no.some(refusesFileAccess));
}

console.log("\nrefusesCapability (a real 3B model said these before it tried any tool):");
{
  const yes = ["I'm sorry, but I can't scan the entire workspace or provide a detailed overview of all files and directories.", "I'm sorry, but I can't create or modify files in this workspace. If you have any other questions, ask!", "I'm sorry, but I can't help with that.", "I'm sorry, but I can't assist with that request.", "I cannot update the file.", "Unfortunately I am unable to run commands.", "I apologize, but I can't read that file."];
  check("a refusal to do the task is matched", yes.every(refusesCapability));
  const no = ["I can help you with a variety of tasks, including reading files.", "Here is the plan. I can't run it until you approve.".repeat(1), "The function cannot be called twice because it is not re-entrant.", "I can't believe how clean this code is.", "Hello! How can I assist you today?", "I'm sorry, but I can't assist with that request. ".repeat(20)];
  check("an ordinary answer, or a refusal that is not at the start, or a long reply, is not matched", !no.some(refusesCapability));
}

console.log("\nasksAboutProject:");
{
  const yes = ["can you see all the files of my project and tell me what it is with detailed information p/s", "tell me what are those files in my workspace", "describe this project", "tell me about my project", "explain my app", "give me an overview of the codebase", "what does this project do", "can you scan entair workspace and give me brief", "scan the whole project", "explore this codebase", "analyze my workspace", "go through all the files in my project"];
  check("questions about what the project is are matched", yes.every((t) => asksAboutProject(t)));
  const no = ["hello", "write me a quick sort in python", "what's in app.py", "explain binary search with a short python example", "tell me about yourself", "fix the bug in my project", "scan app.py for bugs", "explore the options for sorting", "write a brief poem", "x".repeat(250)];
  check("other tasks are not matched", !no.some((t) => asksAboutProject(t)));
  check("overview files are the README first, top level only, at most three", JSON.stringify(overviewFilesIn(["src/app.py", "app.py", "README.md", "package.json", "main.py", "static/css/a.css"])) === JSON.stringify(["README.md", "package.json", "app.py"]));
  check("a folder with none of them gives none", overviewFilesIn(["a.txt", "docs/readme.md"]).length === 0);
}

console.log("\nasksWhatIsInFolder:");
{
  const yes = ["ok what's in my project folder", "can see what's in my workspace p/s", "what is in this directory?", "list the files in the project", "show me the project structure", "what files are here", "tell me what's inside the folder"];
  check("questions about what the open folder holds are matched", yes.every((t) => asksWhatIsInFolder(t)));
  const no = ["can see what's in my app.py", "fix the bug in src/math.js", "hello", "what is in the retry function of this codebase and why does it fail on the third attempt when the server is slow".repeat(3), "explain how the project folder is used by the build", "add a folder picker to the settings page"];
  check("a question about one file, a task or a long request is not matched", !no.some((t) => asksWhatIsInFolder(t)));
  const root = "/Users/me/Desktop/Book-my-show";
  const real = ["see what's in that give me structure p/s", "i mean /Users/me/Desktop/Book-my-show", "what is in that", "give me the structure", "show me the tree", "/Users/me/Desktop/Book-my-show"];
  check("wordings seen with a real 3B model are matched", real.every((t) => asksWhatIsInFolder(t, root)));
  const other = ["can you tell me what", "i mean in my workspace i gave acess to", "explain the structure of the auth module in src/auth.ts", "what is in that file app.py", "fix the bug in /Users/me/Desktop/Book-my-show/app.py please and add tests for the new route"];
  check("an unfinished question, a file task or a path with a task is not matched", !other.some((t) => asksWhatIsInFolder(t, root)));
  check("the folder's path only counts when it is the whole task", !asksWhatIsInFolder("i mean /Users/me/Desktop/Book-my-show", "/Users/me/Desktop/Other") && asksWhatIsInFolder("see what's in that", undefined));
}

console.log("\npartialReadReminder:");
{
  const part = partialReadReminder("src/big.js", { truncated: true, output: { startLine: 1, endLine: 103, totalLines: 352 } });
  check("a partial read gives a note with the lines and the next offset", !!part && part.includes("lines 1 to 103 of src/big.js") && part.includes("352 lines") && part.includes("offset 104"));
  check("it lets the model answer from the part, and tells it not to send the user to read the file", !!part && part.includes("answer it") && part.includes("do not ask the user"));
  const counted = partialReadReminder("src/big.js", { truncated: true, output: { startLine: 1, endLine: 103, totalLines: 352, wholeFile: { functions: 70, classes: 2 } } });
  check("with the app's count of the whole file, the note gives the numbers", !!counted && counted.includes("70 function definitions and 2 class definitions") && counted.includes("do not count the part you see"));
  check("with no count there are no numbers in the note", !!part && !part.includes("function definitions"));
  check("the note says that it is from the app, not the user", !!part && part.startsWith("[Automatic note from the app, not from the user.]"));
  const asked = partialReadReminder("app.py", { truncated: true, output: { startLine: 1, endLine: 103, totalLines: 352, wholeFile: { functions: 13, classes: 3 } } }, "how many functions are in app.py");
  check("a counting question still gets the counts", !!asked && asked.includes("13 function definitions"));
  const edit = partialReadReminder("app.py", { truncated: true, output: { startLine: 1, endLine: 103, totalLines: 352, wholeFile: { functions: 13, classes: 3 } } }, "just update the app.py with better logic");
  check("a request to change the file gets no counts, and is told to edit or ask", !!edit && !edit.includes("function definitions") && edit.includes("edit_file") && edit.includes("one short question"));
  check("a whole file gives no note", partialReadReminder("a.js", { truncated: false, output: { totalLines: 3 } }) === null);
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-small-model-"));
try {
  await fs.mkdir(path.join(root, "src"));
  await fs.mkdir(path.join(root, "test"));
  await fs.writeFile(path.join(root, "src", "math.js"), "function sum(a, b) {\n  return a - b;\n}\nmodule.exports = { sum };\n");
  await fs.writeFile(path.join(root, "src", "extra.js"), "module.exports = {};\n");
  await fs.writeFile(path.join(root, "src", "more.js"), "module.exports = {};\n");
  await fs.writeFile(path.join(root, "src", "third.js"), "module.exports = {};\n");
  await fs.writeFile(path.join(root, "test", "math.test.js"), 'const { sum } = require("../src/math.js");\nrequire("../src/extra");\nrequire("../src/more.js");\nrequire("../src/third.js");\nrequire("../src/missing.js");\n');
  await fs.writeFile(path.join(root, "package.json"), '{ "scripts": { "test": "exit 1" } }');
  await fs.writeFile(path.join(root, "README.md"), "# Tiny Calculator\nA small library that adds numbers. Used to check project overviews.\n");
  await fs.writeFile(path.join(root, ".env"), "SECRET_TOKEN=do-not-read\n");

  const session = (script: ChatResponse[], extra: Record<string, unknown> = {}) => {
    const provider = new MockProvider(script);
    Object.assign(provider, extra);
    return { provider, session: new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "AUTO_SAFE", onApprovalNeeded: async () => ({ approved: true }) }) };
  };
  const collect = async (s: AgentSession, task: string) => {
    const events: AgentEvent[] = [];
    for await (const event of s.run(task)) events.push(event);
    return events;
  };
  const reads = (events: AgentEvent[]) => events.filter((e) => e.type === "tool.start" && e.call.name === "read_file").map((e: any) => e.call.arguments.path as string);

  console.log("\nA task that names a test file (two real models edited the test, not the bug):");
  {
    const { session: s } = session([final("ok")]);
    const read = reads(await collect(s, "The test fails when I run `node test/math.test.js`. Tell me why."));
    check("the test file is read first", read[0] === "test/math.test.js");
    check("then the source file it imports", read[1] === "src/math.js");
    check("at most two imported files are read, in import order", JSON.stringify(read) === JSON.stringify(["test/math.test.js", "src/math.js", "src/extra.js"]));
    check("the model has the source file's content before its first turn", s.getMessages().some((m) => m.role === "tool" && m.content.includes("return a - b")));
  }
  {
    const { session: s } = session([final("ok")]);
    const read = reads(await collect(s, "Explain src/math.js to me."));
    check("a task that names a source file reads only that file", JSON.stringify(read) === JSON.stringify(["src/math.js"]));
  }

  console.log("\nA question about what the project is:");
  {
    const { session: s } = session([final("It is a tiny calculator library.")]);
    const events = await collect(s, "can you see all the files of my project and tell me what it is with detailed information");
    const read = reads(events);
    check("the README and the manifest are read before the model's first turn", read.includes("README.md") && read.includes("package.json"));
    check("the model has the README text", s.getMessages().some((m) => m.role === "tool" && m.content.includes("Tiny Calculator")));
    check("the folder is still listed first", events.find((e) => e.type === "tool.start")?.type === "tool.start" && (events.find((e) => e.type === "tool.start") as any).call.name === "list_directory");
    check("a protected file is never read", !read.includes(".env") && !s.getMessages().some((m) => m.content.includes("do-not-read")));
    check("the app adds a map of the code, as a note and not as a tool", s.getMessages().some((m) => m.role === "user" && m.content.startsWith("[Note from the app") && m.content.includes("src/math.js: sum")));
  }
  {
    const withHook = (tool: string) => {
      const provider = new MockProvider([final("It is a calculator.")]);
      return new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "AUTO_SAFE", getHooks: async () => [{ event: "before_tool", tool, command: "true" }], onApprovalNeeded: async () => ({ approved: true }) });
    };
    const guarded = withHook("read_file");
    await collect(guarded, "tell me about my project");
    check("with a hook that guards reads, no map is built (a hook runs once per call)", !guarded.getMessages().some((m) => m.content.includes("Map of the project")));
    check("the README is still read, through that hook", guarded.getMessages().some((m) => m.role === "tool" && m.content.includes("Tiny Calculator")));
    const other = withHook("edit_file");
    await collect(other, "tell me about my project");
    check("a hook for another tool does not stop the map", other.getMessages().some((m) => m.content.includes("Map of the project")));
  }
  {
    const { session: s } = session([final("The folder has src and test.")]);
    await collect(s, "ok what's in my project folder");
    check("a plain folder question adds no map", !s.getMessages().some((m) => m.content.includes("Map of the project")));
  }
  {
    const { session: s } = session([final("The folder has src and test.")]);
    const events = await collect(s, "ok what's in my project folder");
    check("a plain folder question reads no files", reads(events).length === 0);
  }
  {
    const provider = new MockProvider([final("x")]);
    const s = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "AUTO_SAFE", hasWorkspace: false, onApprovalNeeded: async () => ({ approved: true }) });
    const events = await collect(s, "tell me about my project");
    check("with no folder open nothing is listed or read", !events.some((e) => e.type === "tool.start"));
  }

  console.log("\nA question about what the open folder holds:");
  {
    const { session: s } = session([final("The folder has src and test.")]);
    const events = await collect(s, "ok what's in my project folder");
    const first = events.findIndex((e) => e.type === "tool.start" && e.call.name === "list_directory");
    const tool = s.getMessages().find((m) => m.role === "tool" && m.name === "list_directory");
    check("the folder is listed before the model's first turn", first >= 0 && !!tool && tool.content.includes("src/math.js") && tool.content.includes("package.json"));
    check("the answer comes from that one listing", events.filter((e) => e.type === "tool.start").length === 1);
  }
  {
    // Seen with a real 3B model: the answer named files from the listing, the "unread file" check sent it to read one, and it described only that file.
    const { session: s } = session([final("The folder holds src/math.js and package.json.")]);
    const events = await collect(s, "ok what's in my project folder");
    check("an answer that names files from the listing is not sent back to read one", !events.some((e) => e.type === "status" && e.message.includes("has not read")) && events.filter((e) => e.type === "tool.start").length === 1);
  }
  {
    const { session: s } = session([final("The folder has src and test.")]);
    const events = await collect(s, `i mean ${root}`);
    check("a task that is only the open folder's path lists the folder", events.some((e) => e.type === "tool.start" && e.call.name === "list_directory"));
  }
  {
    const { session: s } = session([final("Hi.")]);
    const events = await collect(s, "hello");
    check("a task that is not about the folder lists nothing", !events.some((e) => e.type === "tool.start"));
  }
  {
    const provider = new MockProvider([final("ok")]);
    const s = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "AUTO_SAFE", hasWorkspace: false, onApprovalNeeded: async () => ({ approved: true }) });
    const events = await collect(s, "what's in my project folder");
    check("with no folder open nothing is listed", !events.some((e) => e.type === "tool.start"));
  }

  console.log("\nA refusal to look, before any tool was tried:");
  {
    const refusal = "I'm sorry, but I don't have access to your local file system or any specific directory on your machine.";
    const list = { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "list_directory", arguments: { path: "src" } }] } } as ChatResponse;
    const { session: s } = session([final(refusal), list, final("src holds math.js, extra.js, more.js and third.js.")], { recoversTextToolCalls: true });
    const events = await collect(s, "what is in the src folder?");
    const nudges = s.getMessages().filter((m) => m.role === "user" && m.content.includes("you do have tools"));
    check("the model is sent back once and told about /folders", nudges.length === 1 && nudges[0]!.content.includes("/folders"));
    check("the model then lists the folder and answers from it", events.some((e) => e.type === "tool.start" && e.call.name === "list_directory") && (events.find((e) => e.type === "done") as any)?.success === true);
    check("the person sees a status line, and the refusal is not the final answer", events.some((e) => e.type === "status" && e.message.includes("cannot reach your files")) && !events.some((e) => e.type === "text" && e.text.includes("don't have access")));
  }
  {
    const refusal = "I don't have access to your local file system.";
    const { session: s } = session([final(refusal), final(refusal)]);
    const events = await collect(s, "what is in the src folder?");
    check("a second refusal is shown, with one nudge only", s.getMessages().filter((m) => m.role === "user" && m.content.includes("you do have tools")).length === 1 && events.some((e) => e.type === "text" && e.text.includes("don't have access")));
  }
  {
    const list = { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "list_directory", arguments: { path: "src" } }] } } as ChatResponse;
    const { session: s } = session([list, final("I don't have access to read the files in that folder, the tool refused.")]);
    await collect(s, "what is in the src folder?");
    check("a refusal after a tool was tried is not sent back", !s.getMessages().some((m) => m.role === "user" && m.content.includes("you do have tools")));
  }

  console.log("\nA refusal to do the task, before any tool was tried (a real 3B model said \"I can't scan the entire workspace\"):");
  {
    const refusal = "I'm sorry, but I can't scan the entire workspace or provide a detailed overview of all files and directories.";
    const list = { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "list_directory", arguments: { path: "src" } }] } } as ChatResponse;
    const { session: s } = session([final(refusal), list, final("src holds math.js and more.")]);
    const events = await collect(s, "show me what is in the src folder please");
    check("the model is sent back once, with the list of its tools", s.getMessages().filter((m) => m.role === "user" && m.content.includes("you can do this with your tools")).length === 1);
    check("it then uses a tool and answers; the refusal is not the answer", events.some((e) => e.type === "tool.start" && e.call.name === "list_directory") && !events.some((e) => e.type === "text" && e.text.includes("I can't scan")));
    check("the person sees a status line about it", events.some((e) => e.type === "status" && e.message.includes("cannot do this")));
  }
  {
    const refusal = "I'm sorry, but I can't assist with that request.";
    const { session: s } = session([final(refusal), final(refusal)]);
    const events = await collect(s, "show me what is in the src folder please");
    check("a second refusal is shown after one nudge only", s.getMessages().filter((m) => m.role === "user" && m.content.includes("you can do this with your tools")).length === 1 && events.some((e) => e.type === "text" && e.text.includes("can't assist")));
  }
  {
    const provider = new MockProvider([final("I'm sorry, but I can't create files in this mode.")]);
    const planSession = new AgentSession({ workspaceRoot: root, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "PLAN", onApprovalNeeded: async () => ({ approved: true }) });
    await collect(planSession, "create the file notes.txt");
    check("in plan mode a refusal to change files is true, and is not sent back", !planSession.getMessages().some((m) => m.role === "user" && m.content.includes("you can do this with your tools")));
  }

  console.log("\nThe nudge after code with no edit_file call:");
  {
    const nudges = async (extra: Record<string, unknown>) => {
      const { session: s } = session([final(`Here is the fix:\n${fence}js\nfunction sum(a, b) { return a + b; }\n${fence}`), final("I only explained.")], extra);
      await collect(s, "fix the bug in src/math.js");
      return s.getMessages().filter((m) => m.role === "user" && m.content.includes("never called edit_file"));
    };
    const local = await nudges({ recoversTextToolCalls: true });
    check("a provider that reads calls from text is shown the JSON form to copy", local.length === 1 && local[0]!.content.includes('{"name": "edit_file", "arguments": {"path":'));
    const cloud = await nudges({});
    check("a provider with real tool calls only is not shown it", cloud.length === 1 && !cloud[0]!.content.includes('"name": "edit_file"'));
  }
  {
    const { session: s } = session([final(`I will run the test next.\n${fence}bash\nnode test/math.test.js\n${fence}`)]);
    const events = await collect(s, "fix the bug in src/math.js");
    check("a block with only a shell command does not cause a nudge", !events.some((e) => e.type === "status" && e.message.includes("nudging")));
  }

  console.log("\nA reply that announces a step and stops:");
  {
    const { session: s } = session([final("Let me check the implementation in src/math.js."), final("The bug is a minus sign."), final("unused")]);
    const events = await collect(s, "why does sum give the wrong result?");
    const done = events.find((e) => e.type === "done") as any;
    check("the model is asked to continue, and its next reply is the answer", done?.summary === "The bug is a minus sign." && s.getMessages().some((m) => m.role === "user" && m.content === ANNOUNCED_ACTION_NUDGE));
    const { session: local } = session([final("Let me check the implementation in src/math.js."), final("done")], { recoversTextToolCalls: true });
    await collect(local, "why does sum give the wrong result?");
    check("a provider that reads calls from text is also shown the form of a call", local.getMessages().some((m) => m.content.startsWith(ANNOUNCED_ACTION_NUDGE) && m.content.includes('{"name": "<name of the tool>"')));
  }
  {
    const { session: s } = session([final("Let me check the file."), final("I'll look at it now."), final("Let me read it."), final("I will open it now."), final("unused")]);
    const events = await collect(s, "why does sum give the wrong result?");
    const pushes = s.getMessages().filter((m) => m.content.startsWith(ANNOUNCED_ACTION_NUDGE)).length;
    check("it is asked three times at most for each task, then the reply stands", pushes === 3 && (events.find((e) => e.type === "done") as any)?.summary === "I will open it now.");
  }

  console.log("\nA large file named in the task:");
  {
    await fs.writeFile(path.join(root, "src", "big.js"), Array.from({ length: 900 }, (_, i) => `const value${i} = ${i};`).join("\n"));
    const { session: s } = session([final("ok")], { contextWindowTokens: 8192 });
    await collect(s, "how many values are in src/big.js?");
    const history = s.getMessages();
    const read = history.findIndex((m) => m.role === "tool" && m.name === "read_file");
    check("the partial read is followed by the app's note in the conversation", read !== -1 && history[read + 1]?.role === "user" && history[read + 1]!.content.includes("of src/big.js, which has 900 lines"));
    check("the result itself ends with what is not shown", JSON.parse(history[read]!.content).output.notShown.includes("are NOT shown above"));
  }

  console.log("\nA small context frees space without a model call:");
  {
    await fs.writeFile(path.join(root, "src", "one.js"), Array.from({ length: 300 }, (_, i) => `const first${i} = ${i};`).join("\n"));
    await fs.writeFile(path.join(root, "src", "two.js"), Array.from({ length: 300 }, (_, i) => `const second${i} = ${i};`).join("\n"));
    await fs.writeFile(path.join(root, "src", "three.js"), Array.from({ length: 300 }, (_, i) => `const third${i} = ${i};`).join("\n"));
    const { session: s, provider } = session([final("one has values"), final("two has values"), final("three has values")], { contextWindowTokens: 8192 });
    await collect(s, "describe src/one.js");
    const events = [...(await collect(s, "describe src/two.js")), ...(await collect(s, "describe src/three.js"))];
    const statuses = events.filter((e) => e.type === "status").map((e: any) => e.message as string);
    check("old tool results are removed when the context fills", statuses.some((m) => /Removed \d old tool results? to free up context/.test(m)));
    check("no summary is asked of the model: one request for each task", provider.receivedRequests.length === 3 && !statuses.some((m) => m.includes("Compacting earlier conversation")));
    const history = s.getMessages();
    check("the model's earlier answers are still there word for word", history.some((m) => m.content === "one has values") && history.some((m) => m.content === "two has values"));
    check("the file of the current request is still there, though the app's note comes after it", history.some((m) => m.role === "tool" && m.content.includes("third0") && m.content.length > 3000));
    check("an old file is a short stub", history.some((m) => m.role === "tool" && m.content.includes("first0") && m.content.length < 700));
  }

  console.log("\nA very small model that is about to change files:");
  {
    check("the two smallest embedded models have a warning", !!smallModelEditWarning("qwen-coder-1.5b")?.includes("Qwen2.5-Coder 1.5B") && !!smallModelEditWarning("qwen-coder-0.5b"));
    check("the default model is not one that is too small for edits", smallModelEditWarning(DEFAULT_EMBEDDED_MODEL) === null && EMBEDDED_MODELS[DEFAULT_EMBEDDED_MODEL].sizeNote.includes("default"));
    check("only the default model is labelled as the default", Object.values(EMBEDDED_MODELS).filter((m) => /— default —/.test(m.sizeNote)).length === 1);
    check("larger and other models have none", smallModelEditWarning("qwen-coder-3b") === null && smallModelEditWarning("qwen-coder-7b") === null && smallModelEditWarning("claude-sonnet-5") === null);
    const run = async (model: string, tasks: string[]) => {
      const provider = new MockProvider(tasks.map(() => final("ok")));
      const s = new AgentSession({ workspaceRoot: root, model, provider, tools: defaultToolRegistry(), permissionMode: "PLAN" });
      const warnings: string[] = [];
      for (const task of tasks) for (const e of await collect(s, task)) if (e.type === "status" && e.message.includes("very small model")) warnings.push(e.message);
      return warnings.length;
    };
    check("the warning is shown for a task that changes files", (await run("qwen-coder-1.5b", ["fix the bug in src/math.js"])) === 1);
    check("it is shown one time in a session", (await run("qwen-coder-1.5b", ["fix the bug in src/math.js", "now update src/extra.js"])) === 1);
    check("a question gets no warning", (await run("qwen-coder-1.5b", ["how does this project work?"])) === 0);
    check("a larger model gets no warning", (await run("qwen-coder-7b", ["fix the bug in src/math.js"])) === 0);
  }

  console.log("\nThe retry after an empty reply:");
  {
    check("it repeats the request", emptyReplyNudge("fix the sum bug").includes("fix the sum bug") && emptyReplyNudge("x").includes("reply was empty"));
    check("a very long request is shortened", emptyReplyNudge("y".repeat(5000)).length < 1800);
    const { session: s } = session([final(""), final("answer")]);
    await collect(s, "what is two plus two?");
    const history = s.getMessages();
    const at = history.findIndex((m) => m.role === "user" && m.content.includes("reply was empty"));
    check("the retry is sent with the repeated request, and the answer follows it", at !== -1 && history[at]!.content.includes("what is two plus two?") && history[at + 1]?.content === "answer");
  }
  {
    const { session: s } = session([{ turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "npm test" } }] } }, final(""), final("")]);
    const done = (await collect(s, "run the tests")).find((e) => e.type === "done") as any;
    check("silence after a failed command ends the task as a failure", done?.success === false && String(done.summary).includes("last command it ran failed"));
  }
  {
    const { session: s } = session([{ turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "node -e 0" } }] } }, final(""), final("")]);
    const done = (await collect(s, "run a quick check")).find((e) => e.type === "done") as any;
    check("silence after a command that passed still ends as a success", done?.success === true);
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
