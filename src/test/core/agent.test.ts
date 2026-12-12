import assert from "node:assert";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PermissionEngine, classifyCommand } from "../../permissions.js";
import { AgentSession, DEFAULT_SYSTEM_PROMPT, NO_FOLDER_NOTE } from "../../agent.js";
import { defaultToolRegistry, ToolRegistry } from "../../toolRegistry.js";
import { MockProvider } from "../../providers/mockProvider.js";
import type { MockScriptEntry } from "../../providers/mockProvider.js";
import { toLlamaHistory, toLlamaFunctions, fromLlamaResult } from "../../providers/embeddedLlama.js";
import type { AgentEvent, ChatMessage, ChatRequest, ChatResponse, HealthCheckResult, ModelProvider, PermissionResponse, Tool, ToolCall } from "../../types.js";
import { ProviderChatError } from "../../types.js";
import { groupDiffIntoSegments } from "../../diffUtil.js";
import { computeFileDiff } from "../../diffCompute.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    console.log(`  ok - ${name}`);
  } else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("Default system prompt:");
check(
  "instructs materializing created/written files via edit_file rather than describing them only in the reply — the exact gap that let a small model answer a \"design a website\" task in prose with no files ever written",
  DEFAULT_SYSTEM_PROMPT.includes("materialize it for real via edit_file")
);
check(
  "gives a concrete WRONG/RIGHT example of the failure mode, not just an abstract rule",
  DEFAULT_SYSTEM_PROMPT.includes("WRONG:") && DEFAULT_SYSTEM_PROMPT.includes("RIGHT:")
);
check(
  "tells the model plain conversation (a greeting, small talk) doesn't imply a file lookup — the exact gap that let a small model answer \"hello\" with \"I don't have any information about a file named 'hello'\"",
  DEFAULT_SYSTEM_PROMPT.toLowerCase().includes("greeting") && DEFAULT_SYSTEM_PROMPT.toLowerCase().includes("doesn't mean there's a file")
);
check(
  "tells the model a general-knowledge/explanatory question about a topic doesn't imply creating a file either — the exact gap that let a small local model respond to \"tell me about plastic decomposition\"/\"tell me about programming\" by inventing an unrequested .md file instead of just answering (real bug report)",
  DEFAULT_SYSTEM_PROMPT.includes("Discussing or explaining a topic is never, on its own, a request to create a document")
);
check(
  "tells the model to say so explicitly when every real attempt at something failed, and to label a from-memory fallback as a guess — the exact gap that let a small model, after two failed run_command attempts to search the web, silently answer from training data formatted as if it were real search results, with nothing telling the user that's what happened (real bug report)",
  DEFAULT_SYSTEM_PROMPT.includes("never present it in a way that could be mistaken for a verified result")
);

console.log("\nCommand risk classification:");
check("rm is DESTRUCTIVE", classifyCommand("rm -rf foo") === "DESTRUCTIVE");
check("git status is SAFE_READ", classifyCommand("git status") === "SAFE_READ");
check("npm install is NETWORK", classifyCommand("npm install left-pad") === "NETWORK");
check("unrecognized command is UNKNOWN", classifyCommand("some-custom-tool --flag") === "UNKNOWN");
// Security audit final-review Critical #2: these run a repo's own
// test-runner script (arbitrary repo-defined code), not a read — moved
// out of SAFE_READ into their own PROJECT_SCRIPT tier, which always
// evaluates to ASK from the engine's own stateless perspective (see
// permissions.test.ts and agent.ts's projectScriptApprovedThisTask for
// the once-per-task override that still lets this stay usable).
check("cargo test is PROJECT_SCRIPT, not SAFE_READ", classifyCommand("cargo test") === "PROJECT_SCRIPT");
check("go test is PROJECT_SCRIPT, not SAFE_READ", classifyCommand("go test ./...") === "PROJECT_SCRIPT");

console.log("\nPermission engine:");
{
  const engine = new PermissionEngine("PLAN");
  const call: ToolCall = { id: "1", name: "edit_file", arguments: {} };
  check("PLAN mode denies WRITE", engine.evaluate(call, "WRITE") === "DENY");
  check("PLAN mode allows READ", engine.evaluate({ ...call, name: "read_file" }, "READ") === "ALLOW");
}
{
  const engine = new PermissionEngine("DEFAULT");
  check("DEFAULT mode asks before WRITE", engine.evaluate({ id: "1", name: "edit_file", arguments: {} }, "WRITE") === "ASK");
  check(
    "DEFAULT mode asks before destructive command",
    engine.evaluate({ id: "2", name: "run_command", arguments: { command: "rm -rf /" } }, "EXECUTE") === "ASK"
  );
  check(
    "DEFAULT mode allows safe read command",
    engine.evaluate({ id: "3", name: "run_command", arguments: { command: "git status" } }, "EXECUTE") === "ALLOW"
  );
}
{
  const engine = new PermissionEngine("ACCEPT_EDITS");
  check("ACCEPT_EDITS allows WRITE", engine.evaluate({ id: "1", name: "edit_file", arguments: {} }, "WRITE") === "ALLOW");
  check(
    "ACCEPT_EDITS still asks before destructive command",
    engine.evaluate({ id: "2", name: "run_command", arguments: { command: "git reset --hard" } }, "EXECUTE") === "ASK"
  );
}

console.log("\nEmbedded llama provider conversion:");
{
  const history = toLlamaHistory([
    { role: "system", content: "sys" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ]);
  check(
    "toLlamaHistory converts plain system/user/assistant turns",
    JSON.stringify(history) ===
      JSON.stringify([
        { type: "system", text: "sys" },
        { type: "user", text: "hi" },
        { type: "model", response: ["hello"] },
      ])
  );
}
{
  const history = toLlamaHistory([
    { role: "user", content: "do it" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "c1", name: "read_file", arguments: { path: "a.js" } }],
    },
    { role: "tool", tool_call_id: "c1", name: "read_file", content: "file contents" },
  ]);
  check(
    "toLlamaHistory folds a tool result into its function call's result field",
    JSON.stringify(history[1]) ===
      JSON.stringify({
        type: "model",
        response: [{ type: "functionCall", name: "read_file", params: { path: "a.js" }, result: "file contents" }],
      })
  );
}
{
  check("toLlamaFunctions returns undefined for no tools", toLlamaFunctions(undefined) === undefined);
  const fns = toLlamaFunctions([{ name: "read_file", description: "reads a file", inputSchema: { type: "object" } }]);
  check(
    "toLlamaFunctions maps tool schemas by name",
    JSON.stringify(fns) === JSON.stringify({ read_file: { description: "reads a file", params: { type: "object" } } })
  );
}
{
  const { turn } = fromLlamaResult({ response: "done", functionCalls: undefined });
  check("fromLlamaResult returns a final turn when there are no function calls", JSON.stringify(turn) === JSON.stringify({ type: "final", content: "done" }));
}
{
  const { turn } = fromLlamaResult({
    response: "",
    functionCalls: [{ functionName: "read_file", params: { path: "a.js" } }],
  });
  check(
    "fromLlamaResult returns a tool_calls turn with synthesized ids",
    JSON.stringify(turn) ===
      JSON.stringify({ type: "tool_calls", toolCalls: [{ id: "call_0", name: "read_file", arguments: { path: "a.js" } }] })
  );
  check(
    "a genuinely-flagged tool call (real functionCalls present) never carries recoveredFromTextFallback — that flag means the opposite happened",
    turn.type === "tool_calls" && turn.recoveredFromTextFallback === undefined
  );
}
{
  // Some GGUF quantizations mis-flag their <tool_call> control token (node-llama-cpp
  // can't grammar-constrain into a token it doesn't recognize as special), so the
  // model falls back to free text that still happens to be shaped like a call.
  const { turn } = fromLlamaResult({
    response: '```json\n{\n  "name": "list_directory",\n  "arguments": {\n    "path": "."\n  }\n}\n```',
    functionCalls: undefined,
  });
  check(
    "fromLlamaResult recovers a tool call from a fenced JSON-only response",
    JSON.stringify(turn) ===
      JSON.stringify({ type: "tool_calls", toolCalls: [{ id: "call_0", name: "list_directory", arguments: { path: "." } }], recoveredFromTextFallback: true })
  );
}
{
  const { turn } = fromLlamaResult({ response: '{"name": "read_file", "arguments": {"path": "a.js"}}', functionCalls: undefined });
  check(
    "fromLlamaResult recovers a tool call from a bare JSON-only response",
    JSON.stringify(turn) ===
      JSON.stringify({ type: "tool_calls", toolCalls: [{ id: "call_0", name: "read_file", arguments: { path: "a.js" } }], recoveredFromTextFallback: true })
  );
}
{
  const { turn } = fromLlamaResult({ response: "I don't have information about that.", functionCalls: undefined });
  check("fromLlamaResult leaves ordinary prose as a final turn", turn.type === "final" && turn.content === "I don't have information about that.");
}
{
  const { turn } = fromLlamaResult({ response: '{"foo": "bar"}', functionCalls: undefined });
  check(
    "fromLlamaResult leaves JSON that isn't shaped like a call as a final turn",
    turn.type === "final" && turn.content === '{"foo": "bar"}'
  );
}
{
  // Correctness audit finding (provider Medium #2): fromLlamaResult used
  // to silently DROP this explanatory text entirely (no `content` field
  // at all on the recovered tool_calls turn) — tryParseFallbackToolCall's
  // own doc comment says prose before/after the recovered call is
  // expected, so it must survive as `content`, not vanish from the
  // transcript.
  const { turn } = fromLlamaResult({
    response: 'I\'ll check the project structure first.\n\n{"name": "list_directory", "arguments": {"path": "."}}',
    functionCalls: undefined,
  });
  check(
    "fromLlamaResult recovers a tool call preceded by explanatory prose",
    turn.type === "tool_calls" && JSON.stringify(turn.toolCalls) === JSON.stringify([{ id: "call_0", name: "list_directory", arguments: { path: "." } }])
  );
  check(
    "...and keeps the preceding prose as content instead of silently dropping it",
    turn.type === "tool_calls" && turn.content === "I'll check the project structure first."
  );
}
{
  const { turn } = fromLlamaResult({
    response: 'Let me look at that file.\n\n```json\n{"name": "read_file", "arguments": {"path": "a.js"}}\n```\n\nOne moment.',
    functionCalls: undefined,
  });
  check(
    "fromLlamaResult recovers a fenced tool call surrounded by prose on both sides",
    turn.type === "tool_calls" && JSON.stringify(turn.toolCalls) === JSON.stringify([{ id: "call_0", name: "read_file", arguments: { path: "a.js" } }])
  );
  check(
    "...and keeps BOTH the preceding and following prose as content, joined, with the fence markers themselves excluded",
    turn.type === "tool_calls" && turn.content === "Let me look at that file.\n\nOne moment."
  );
}
{
  const { turn } = fromLlamaResult({
    response: 'The schema for a call looks roughly like {"example": true} in general.',
    functionCalls: undefined,
  });
  check(
    "fromLlamaResult still leaves prose with an unrelated JSON-looking fragment as a final turn",
    turn.type === "final"
  );
}
{
  // The exact failure observed live from Qwen2.5-Coder 1.5B: correctly
  // escapes quotes almost everywhere in a large HTML content value, but
  // leaves ONE pair raw (`href="/"` instead of `href=\"/\"`) — otherwise
  // well-formed JSON that a strict JSON.parse rejects outright.
  const response =
    '{"name": "edit_file", "arguments": {"path": "public/index.html", ' +
    '"content": "<a href=\\"/cart\\">Cart</a> and <a href="/">Home</a> and <a href=\\"/checkout\\">Checkout</a>"}}';
  const { turn } = fromLlamaResult({ response, functionCalls: undefined });
  check(
    "fromLlamaResult recovers a tool call despite one unescaped quote pair amid otherwise-correct escaping",
    turn.type === "tool_calls" && turn.toolCalls[0]?.name === "edit_file" && turn.toolCalls[0]?.arguments.path === "public/index.html"
  );
  check(
    "the recovered content preserves the correctly-escaped parts exactly, and keeps the unescaped quotes as literal quote characters",
    turn.type === "tool_calls" &&
      turn.toolCalls[0]?.arguments.content === '<a href="/cart">Cart</a> and <a href="/">Home</a> and <a href="/checkout">Checkout</a>'
  );
}
{
  // A genuinely broken candidate (an actually-unbalanced/nonsense object,
  // not just a missed escape) must still fail cleanly rather than recover
  // something wrong — the repair pass is best-effort, not a guarantee.
  const { turn } = fromLlamaResult({
    response: '{"name": "edit_file", "arguments": {"path": "a.js", "content": "unterminated',
    functionCalls: undefined,
  });
  check("a truly malformed candidate still falls back to a final (prose) turn, not a wrong recovery", turn.type === "final");
}
{
  const history = toLlamaHistory([
    { role: "user", content: "what's this", images: [{ name: "photo.png", mediaType: "image/png", dataBase64: "AAAA" }] },
  ]);
  check(
    "an attached image folds into the user turn's text as an honest can't-see-images note, not silently dropped",
    history[0]?.type === "user" && (history[0] as any).text === "what's this\n\n[Attached image: photo.png — this local model can't see images.]"
  );
}
{
  const history = toLlamaHistory([
    { role: "user", content: "summarize", textAttachments: [{ name: "notes.txt", content: "key point: X" }] },
  ]);
  check(
    "a text attachment folds in exactly like the other two providers",
    history[0]?.type === "user" && (history[0] as any).text === "summarize\n\n--- Attached file: notes.txt ---\nkey point: X\n---"
  );
}
{
  const history = toLlamaHistory([{ role: "user", content: "plain question" }]);
  check("a message with no attachments is unaffected", history[0]?.type === "user" && (history[0] as any).text === "plain question");
}

console.log("\nAuto-read named files before the first turn:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    const script: ChatResponse[] = [{ turn: { type: "final", content: "It adds two numbers." } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: string[] = [];
    let readCall: ToolCall | undefined;
    for await (const event of session.run("what does math.js do")) {
      events.push(event.type);
      if (event.type === "tool.start" && event.call.name === "read_file") readCall = event.call;
    }

    check(
      "a task naming a real file auto-reads it before the model's first turn",
      readCall?.arguments.path === "math.js" && events.indexOf("tool.start") < events.indexOf("status")
    );
  }

  {
    const script: ChatResponse[] = [{ turn: { type: "final", content: "No such file here." } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    let sawToolStart = false;
    for await (const event of session.run("what does nonexistent.py do")) {
      if (event.type === "tool.start") sawToolStart = true;
    }

    check("a task naming a file that doesn't exist triggers no auto-read (silently skipped)", !sawToolStart);
  }
})();

console.log("\nAuto-load matching skills before the first turn:");
await (async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-skills-test-"));
  try {
    {
      const script: ChatResponse[] = [{ turn: { type: "final", content: "Here's how to debug it." } }];
      const provider = new MockProvider(script);
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider,
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
      });

      const events: string[] = [];
      let loadCall: ToolCall | undefined;
      let decision: string | undefined;
      for await (const event of session.run("why is this test flaky, it only fails sometimes")) {
        events.push(event.type);
        if (event.type === "tool.start" && event.call.name === "load_skill") loadCall = event.call;
        if (event.type === "permission.request" && event.call.name === "load_skill") decision = event.decision;
      }

      check(
        "a task matching the real built-in debug-flaky-test skill auto-loads it before the model's first turn",
        loadCall?.arguments.id === "debug-flaky-test" && events.indexOf("tool.start") < events.indexOf("status")
      );
      check("a built-in skill needs no approval — its permission decision is ALLOW, not ASK (security review finding C1)", decision === "ALLOW");
      check(
        "the skill's body actually reaches the provider as a tool message in the conversation history, not just as an event (final-review finding I2)",
        provider.receivedRequests[0]?.messages.some((m) => m.role === "tool" && m.name === "load_skill" && m.content.includes("Shared mutable state between tests")) === true
      );
    }

    {
      const script: ChatResponse[] = [{ turn: { type: "final", content: "Added the login button." } }];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
      });

      let sawLoadSkill = false;
      for await (const event of session.run("add a login button to the homepage")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") sawLoadSkill = true;
      }
      check("a task matching no skill's triggers loads nothing", !sawLoadSkill);
    }

    {
      // Same session, two separate tasks: the second must not re-load a
      // skill the first task already loaded.
      const script: ChatResponse[] = [
        { turn: { type: "final", content: "First answer." } },
        { turn: { type: "final", content: "Second answer." } },
      ];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
      });

      let loadsInFirstTask = 0;
      for await (const event of session.run("this test is flaky")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") loadsInFirstTask++;
      }
      check("the first task loads the matching skill exactly once", loadsInFirstTask === 1);

      let loadsInSecondTask = 0;
      for await (const event of session.run("this other test is also flaky")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") loadsInSecondTask++;
      }
      check("a later task in the SAME session never re-loads a skill already loaded earlier", loadsInSecondTask === 0);
    }

    console.log(
      "\n  Security-review finding C1: user-authored skills live inside the workspace, which a cloned/compromised repo could plant — they must ASK before injecting, not auto-ALLOW like a built-in skill:"
    );
    {
      // A user-authored skill, with NO onApprovalNeeded configured —
      // mirrors every other ASK call site's documented fallback
      // (`{ approved: false }`) when nothing is wired up.
      const skillDir = path.join(workspaceRoot, ".localagent", "skills", "unapproved-skill");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(skillDir + "/SKILL.md", `---\nname: Unapproved\ndescription: d\ntriggers: [unapprovedtrigger]\n---\nShould never be injected.`);

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        // onApprovalNeeded deliberately omitted.
      });

      const events: string[] = [];
      let decision: string | undefined;
      for await (const event of session.run("unapprovedtrigger shows up here")) {
        events.push(event.type);
        if (event.type === "permission.request" && event.call.name === "load_skill") decision = event.decision;
      }
      check("a user-authored skill's permission decision is ASK, not auto-ALLOW", decision === "ASK");
      check("with no onApprovalNeeded wired up (the default-reject fallback), the skill is never actually injected", !events.includes("tool.result"));

      let askedAgain = false;
      for await (const event of session.run("unapprovedtrigger comes up again")) {
        if (event.type === "permission.request" && event.call.name === "load_skill") askedAgain = true;
      }
      check("a rejected skill is not asked about again later in the same session", !askedAgain);

      await fs.rm(skillDir, { recursive: true, force: true });
    }

    {
      // Same skill, this time with onApprovalNeeded approving it.
      const skillDir = path.join(workspaceRoot, ".localagent", "skills", "approved-skill");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        skillDir + "/SKILL.md",
        `---\nname: Approved\ndescription: d\ntriggers: [approvedtrigger]\n---\nShould be injected once approved.`
      );

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const provider = new MockProvider(script);
      const approvalRequests: ToolCall[] = [];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider,
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        onApprovalNeeded: async (call) => {
          approvalRequests.push(call);
          return { approved: true };
        },
      });

      let loadedId: unknown;
      for await (const event of session.run("approvedtrigger shows up here")) {
        if (event.type === "tool.result" && event.call.name === "load_skill") loadedId = event.call.arguments.id;
      }
      check("once approved via onApprovalNeeded, the user-authored skill IS injected", loadedId === "approved-skill");
      check(
        "the approval request carries the full body, triggers, and source so a human can actually judge it before approving",
        approvalRequests[0]?.arguments.body === "Should be injected once approved." &&
          JSON.stringify(approvalRequests[0]?.arguments.triggers) === JSON.stringify(["approvedtrigger"]) &&
          approvalRequests[0]?.arguments.source === "user"
      );
      check(
        "the approval request names whether this skill overrides a built-in one (false here — no such built-in skill exists)",
        approvalRequests[0]?.arguments.overridesBuiltin === false
      );

      await fs.rm(skillDir, { recursive: true, force: true });
    }

    {
      // A user-authored skill overriding a built-in skill's id must win —
      // approved via onApprovalNeeded, same as any other user skill.
      const skillDir = path.join(workspaceRoot, ".localagent", "skills", "debug-flaky-test");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        `---\nname: My Override\ndescription: a project-specific override\ntriggers: [flaky]\n---\nOverridden project-specific body.`
      );

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const approvalRequests: ToolCall[] = [];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        onApprovalNeeded: async (call) => {
          approvalRequests.push(call);
          return { approved: true };
        },
      });

      let injectedBody = "";
      let loadSkillResultCount = 0;
      for await (const event of session.run("this flaky test needs fixing")) {
        if (event.type === "tool.result" && event.call.name === "load_skill") {
          injectedBody = JSON.stringify(event.result);
          loadSkillResultCount++;
        }
      }
      check(
        "a user-authored skill sharing a built-in skill's id wins (the override body is injected, not the built-in one)",
        injectedBody.includes("Overridden project-specific body.") && !injectedBody.includes("Shared mutable state between tests")
      );
      check("exactly one load_skill result fires — not both the override AND the built-in it replaces", loadSkillResultCount === 1);
      check("the approval request flags that this skill overrides a built-in one of the same id", approvalRequests[0]?.arguments.overridesBuiltin === true);

      await fs.rm(path.join(workspaceRoot, ".localagent"), { recursive: true, force: true });
    }

    {
      // A task matching more than MAX_SKILLS_PER_TASK skills injects only
      // the cap, not all of them — and now that discovery sorts by id
      // (final-review finding I3), it's deterministic WHICH 3 win.
      const skillsDir = path.join(workspaceRoot, ".localagent", "skills");
      for (let i = 1; i <= 4; i++) {
        const dir = path.join(skillsDir, `many-${i}`);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: Many ${i}\ndescription: d\ntriggers: [manytrigger]\n---\nBody ${i}.`);
      }

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        onApprovalNeeded: async () => ({ approved: true }),
      });

      const loadedIds: unknown[] = [];
      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (msg: string) => warnings.push(msg);
      try {
        for await (const event of session.run("manytrigger shows up here")) {
          if (event.type === "tool.start" && event.call.name === "load_skill") loadedIds.push(event.call.arguments.id);
        }
      } finally {
        console.warn = originalWarn;
      }
      check(
        "a task matching more skills than the cap only injects up to MAX_SKILLS_PER_TASK of them, specifically the first 3 in sorted order",
        JSON.stringify(loadedIds) === JSON.stringify(["many-1", "many-2", "many-3"])
      );
      check(
        "a warning is actually logged naming the skipped skill (Review Focus #3, final-review finding I2)",
        warnings.some((w) => w.includes("many-4"))
      );

      await fs.rm(skillsDir, { recursive: true, force: true });
    }

    {
      // One malformed skill alongside a valid one: the valid one still loads.
      const skillsDir = path.join(workspaceRoot, ".localagent", "skills");
      const goodDir = path.join(skillsDir, "good-skill");
      await fs.mkdir(goodDir, { recursive: true });
      await fs.writeFile(path.join(goodDir, "SKILL.md"), `---\nname: Good\ndescription: d\ntriggers: [gizmo]\n---\nGood body.`);
      const badDir = path.join(skillsDir, "bad-skill");
      await fs.mkdir(badDir, { recursive: true });
      await fs.writeFile(path.join(badDir, "SKILL.md"), `---\nname: Bad\n---\nmissing fields`);

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        onApprovalNeeded: async () => ({ approved: true }),
      });

      let loadedId: unknown;
      for await (const event of session.run("show me the gizmo")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") loadedId = event.call.arguments.id;
      }
      check("a malformed sibling skill doesn't block a valid skill from loading", loadedId === "good-skill");

      await fs.rm(skillsDir, { recursive: true, force: true });
    }

    console.log("\n  Final-review finding I1: a skill body longer than the cap is truncated consistently, with a warning, not silently cut into invalid JSON:");
    {
      const bigBody = "x".repeat(7000);
      const skillDir = path.join(workspaceRoot, ".localagent", "skills", "big-skill");
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(skillDir + "/SKILL.md", `---\nname: Big\ndescription: d\ntriggers: [bigtrigger]\n---\n${bigBody}`);

      const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (msg: string) => warnings.push(msg);
      let resultJson: any;
      try {
        const session = new AgentSession({
          workspaceRoot,
          model: "mock",
          provider: new MockProvider(script),
          tools: defaultToolRegistry(),
          permissionMode: "PLAN",
          onApprovalNeeded: async () => ({ approved: true }),
        });
        for await (const event of session.run("bigtrigger shows up here")) {
          if (event.type === "tool.result" && event.call.name === "load_skill") resultJson = event.result;
        }
      } finally {
        console.warn = originalWarn;
      }
      check("the yielded result is valid (parseable) JSON, not a mid-string cut", typeof resultJson === "object" && resultJson !== null);
      check("the body is truncated well under the original 7000 chars", (resultJson?.output?.body?.length ?? 0) < 7000);
      check("the result honestly flags that it was truncated", resultJson?.output?.truncated === true);
      check("a warning is logged naming the truncated skill", warnings.some((w) => w.includes("big-skill")));

      await fs.rm(skillDir, { recursive: true, force: true });
    }

    console.log(
      "\n  Deferred-minor finding M6: a cancellation mid-injection (the consumer stops pulling events before the skill is actually shown) must not permanently mark the skill 'loaded':"
    );
    {
      const script: ChatResponse[] = [
        { turn: { type: "final", content: "First." } },
        { turn: { type: "final", content: "Second." } },
      ];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
      });

      // Stop consuming right after tool.start fires, before tool.result
      // and the final messages.push — breaking a for-await-of loop calls
      // .return() on the generator, so it suspends exactly there and
      // never reaches whatever code sits after the next yield. tool.start
      // (not permission.request) is the right point: in the pre-fix code,
      // loadedSkillIds.add() already ran by the time tool.start is
      // yielded, so breaking any earlier wouldn't exercise the bug at all.
      for await (const event of session.run("why is this test flaky, it only fails sometimes")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") break;
      }

      let loadedOnRetry = false;
      for await (const event of session.run("this test is flaky again")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") loadedOnRetry = true;
      }
      check(
        "a skill whose injection was interrupted before completion is retried on the next task, not permanently suppressed as already-loaded",
        loadedOnRetry
      );
    }

    console.log("\n  Deferred-minor finding M5: a resumed session seeds loadedSkillIds from its own prior history:");
    {
      const priorMessages: ChatMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "this test is flaky" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "skill_debug-flaky-test", name: "load_skill", arguments: { id: "debug-flaky-test" } }],
        },
        {
          role: "tool",
          tool_call_id: "skill_debug-flaky-test",
          name: "load_skill",
          content: JSON.stringify({ ok: true, output: { id: "debug-flaky-test", name: "x", body: "y", source: "builtin", truncated: false } }),
        },
        { role: "assistant", content: "ok" },
      ];
      const script: ChatResponse[] = [{ turn: { type: "final", content: "Second answer." } }];
      const session = new AgentSession({
        workspaceRoot,
        model: "mock",
        provider: new MockProvider(script),
        tools: defaultToolRegistry(),
        permissionMode: "PLAN",
        initialMessages: priorMessages,
      });

      let sawLoadSkill = false;
      for await (const event of session.run("this test is flaky again")) {
        if (event.type === "tool.start" && event.call.name === "load_skill") sawLoadSkill = true;
      }
      check(
        "a session resumed via initialMessages doesn't re-inject a skill its own prior history already shows was loaded",
        !sawLoadSkill
      );
    }
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
})();

console.log("\nDeferred-minor finding M5: switching workspaces resets loadedSkillIds, so a same-id skill in a DIFFERENT workspace isn't wrongly suppressed:");
await (async () => {
  const workspaceA = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-skills-wsA-"));
  const workspaceB = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-skills-wsB-"));
  try {
    for (const ws of [workspaceA, workspaceB]) {
      const dir = path.join(ws, ".localagent", "skills", "shared-id-skill");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "SKILL.md"), `---\nname: Shared\ndescription: d\ntriggers: [sharedidtrigger]\n---\nbody`);
    }
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "First." } },
      { turn: { type: "final", content: "Second." } },
    ];
    const session = new AgentSession({
      workspaceRoot: workspaceA,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
      onApprovalNeeded: async () => ({ approved: true }),
    });

    let loadedInA = false;
    for await (const event of session.run("sharedidtrigger shows up here")) {
      if (event.type === "tool.start" && event.call.name === "load_skill") loadedInA = true;
    }
    check("the skill loads in workspace A", loadedInA);

    session.setWorkspaceRoot(workspaceB);
    let loadedInB = false;
    for await (const event of session.run("sharedidtrigger shows up here too")) {
      if (event.type === "tool.start" && event.call.name === "load_skill") loadedInB = true;
    }
    check(
      "switching to a different workspace resets loadedSkillIds, so the same id's skill in workspace B still loads, rather than being wrongly suppressed as already-loaded",
      loadedInB
    );
  } finally {
    await fs.rm(workspaceA, { recursive: true, force: true });
    await fs.rm(workspaceB, { recursive: true, force: true });
  }
})();

console.log(
  "\nDeferred-minor finding M7: a MODEL-issued load_skill call (imitating the synthetic ones it saw in its own history) resolves gracefully, not as an Unknown tool:"
);
await (async () => {
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-model-load-skill-test-"));
  try {
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "load_skill", arguments: {} }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    let toolResultContent: string | undefined;
    for await (const event of session.run("some ordinary task")) {
      if (event.type === "tool.result" && event.call.id === "c1") toolResultContent = JSON.stringify(event.result);
    }
    check(
      "a model-issued load_skill call succeeds instead of hitting 'Unknown tool: load_skill'",
      toolResultContent !== undefined && !toolResultContent.includes("Unknown tool") && toolResultContent.includes('"ok":true')
    );
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  }
})();

console.log("\nResumable message history:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  const seeded: import("../../types.js").ChatMessage[] = [
    { role: "system", content: "custom system prompt from a prior session" },
    { role: "user", content: "earlier task" },
    { role: "assistant", content: "earlier response" },
  ];

  const script: ChatResponse[] = [{ turn: { type: "final", content: "new answer" } }];
  const session = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    initialMessages: seeded,
  });

  check(
    "getMessages returns the seeded initial messages before any run",
    JSON.stringify(session.getMessages()) === JSON.stringify(seeded)
  );

  const before = session.getMessages();
  for await (const _event of session.run("new task")) {
    // drain
  }
  const after = session.getMessages();

  check("getMessages grows from the seeded history, not from scratch", after.length > seeded.length);
  check(
    "the seeded turns are preserved in order at the start of the history",
    JSON.stringify(after.slice(0, seeded.length)) === JSON.stringify(seeded)
  );
  check("getMessages returns a copy, not the live array", before !== session.getMessages());

  const freshSession = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider([{ turn: { type: "final", content: "x" } }]),
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
  });
  check(
    "without initialMessages, a session still starts with just the system prompt",
    freshSession.getMessages().length === 1 && freshSession.getMessages()[0]?.role === "system"
  );

  // Correctness audit finding (session High #2): resuming a session with a
  // real prior checkpoint hash must restore getCheckpointHash() to it —
  // without this, "Revert this task" silently becomes unavailable the
  // moment a session is resumed, with no indication to the user.
  const resumedWithCheckpoint = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider([{ turn: { type: "final", content: "x" } }]),
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    initialMessages: seeded,
    initialCheckpointHash: "abc123fakehash",
  });
  check("initialCheckpointHash seeds getCheckpointHash() on a resumed session", resumedWithCheckpoint.getCheckpointHash() === "abc123fakehash");

  const resumedWithoutCheckpoint = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider([{ turn: { type: "final", content: "x" } }]),
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    initialCheckpointHash: null,
  });
  check("a null/absent initialCheckpointHash leaves getCheckpointHash() at null, same as today", resumedWithoutCheckpoint.getCheckpointHash() === null);

  // Correctness audit: getPermissionMode()/getPlanFirst() must reflect the
  // LIVE setting (after a mid-session edit), not just the value a session
  // started with — sessionRegistry.ts's persistSession relies on this to
  // never persist stale provider/mode/planFirst.
  const liveSettingsSession = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider([{ turn: { type: "final", content: "x" } }]),
    tools: defaultToolRegistry(),
    permissionMode: "DEFAULT",
    planFirst: false,
  });
  check("getPermissionMode() reflects the mode the session started with", liveSettingsSession.getPermissionMode() === "DEFAULT");
  check("getPlanFirst() reflects the planFirst the session started with", liveSettingsSession.getPlanFirst() === false);
  liveSettingsSession.setPermissionMode("PLAN");
  liveSettingsSession.setPlanFirst(true);
  check("getPermissionMode() reflects a live setPermissionMode call, not the original value", liveSettingsSession.getPermissionMode() === "PLAN");
  check("getPlanFirst() reflects a live setPlanFirst call, not the original value", liveSettingsSession.getPlanFirst() === true);
})();

console.log("\nMid-turn cancellation backfill doesn't over-scope to earlier turns:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  let session: AgentSession;
  const cancelTool: Tool = {
    name: "trigger_cancel",
    description: "test-only tool that cancels the session as a side effect of executing",
    permission: "READ",
    inputSchema: {},
    execute: async () => {
      session.cancel();
      return { ok: true, output: "cancelled" };
    },
  };
  const noopTool: Tool = {
    name: "noop",
    description: "test-only tool that should never actually run once cancelled",
    permission: "READ",
    inputSchema: {},
    execute: async () => ({ ok: true, output: "noop" }),
  };

  const script: ChatResponse[] = [
    // Task 1: a single tool call using id "call_1", answered normally.
    { turn: { type: "tool_calls", toolCalls: [{ id: "call_1", name: "noop", arguments: {} }] } },
    { turn: { type: "final", content: "task 1 done" } },
    // Task 2: two calls in one turn. The first (id "call_0") triggers
    // cancellation as a side effect and still gets a real reply, since the
    // cancelled check only runs at the top of each loop iteration. The
    // second reuses id "call_1" — the SAME id task 1 already answered — and
    // must still get its own backfilled reply for *this* turn, not be
    // skipped because a call with that id was answered in an earlier turn.
    {
      turn: {
        type: "tool_calls",
        toolCalls: [
          { id: "call_0", name: "trigger_cancel", arguments: {} },
          { id: "call_1", name: "noop", arguments: {} },
        ],
      },
    },
  ];

  session = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider: new MockProvider(script),
    tools: new ToolRegistry([cancelTool, noopTool]),
    permissionMode: "DEFAULT",
  });

  for await (const _event of session.run("first task")) {
    // drain
  }
  for await (const _event of session.run("second task")) {
    // drain
  }

  const messages = session.getMessages();
  const toolReplies = messages.filter((m) => m.role === "tool");
  const call1Replies = toolReplies.filter((m) => m.tool_call_id === "call_1");

  check("id 'call_1' is answered once per turn it appears in, not deduped across turns", call1Replies.length === 2);
  check(
    "the second turn's reused call_1 gets a synthetic 'cancelled before execution' reply, not silently dropped",
    (call1Replies[1]?.content ?? "").includes("Cancelled before execution")
  );
})();

console.log("\nstopCurrentTask() aborts an in-flight provider call and ends only the current task:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  /** Hangs on its first chat() call until the request's AbortSignal fires (simulating a real in-flight HTTP/SDK call being aborted), then answers normally on every later call — lets this test verify BOTH that stopCurrentTask() actually aborts the live call, and that the session is still usable for a next task afterward. */
  class HangingThenRespondingProvider implements ModelProvider {
    id = "test-hanging";
    calls = 0;
    lastSignal: AbortSignal | undefined;
    private resolveReady!: () => void;
    readonly readyForAbort = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    async listModels() {
      return [];
    }
    async healthCheck(): Promise<HealthCheckResult> {
      return { ok: true };
    }
    async chat(request: ChatRequest): Promise<ChatResponse> {
      this.calls++;
      this.lastSignal = request.signal;
      if (this.calls === 1) {
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" })));
          this.resolveReady();
        });
      }
      return { turn: { type: "final", content: "second task done" } };
    }
  }

  const provider = new HangingThenRespondingProvider();
  const session = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider,
    tools: defaultToolRegistry(),
    permissionMode: "DEFAULT",
  });

  const events: AgentEvent[] = [];
  const gen = session.run("do something slow");
  // Drain events up to (not past) the "Turn 1: thinking..." status, which
  // fires right before the loop's await chat() call — stopping right after
  // it is the first safe moment to abort a REAL in-flight call rather than
  // one that hasn't started yet.
  let result = await gen.next();
  while (!result.done && !(result.value.type === "status" && result.value.message.startsWith("Turn 1"))) {
    events.push(result.value);
    result = await gen.next();
  }
  if (!result.done) events.push(result.value);

  const pendingNext = gen.next();
  await provider.readyForAbort;
  session.stopCurrentTask();
  result = await pendingNext;
  while (!result.done) {
    events.push(result.value);
    result = await gen.next();
  }

  const doneEvent = events.find((e) => e.type === "done");
  check(
    "the task ends with a 'Cancelled by user' done event, not a provider-error one",
    doneEvent?.type === "done" && doneEvent.success === false && doneEvent.summary === "Cancelled by user."
  );
  check("the provider's in-flight call actually received an aborted signal", provider.lastSignal?.aborted === true);
  check("no 'error' event was emitted — this is a deliberate stop, not a failure", !events.some((e) => e.type === "error"));

  const secondTaskEvents: AgentEvent[] = [];
  for await (const event of session.run("a second task after the stop")) secondTaskEvents.push(event);
  const secondDone = secondTaskEvents.find((e) => e.type === "done");
  check(
    "the session is still usable for a later task after stopCurrentTask() — not left permanently broken",
    secondDone?.type === "done" && secondDone.success === true
  );
})();

console.log("\nRead-before-write safety override:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "edit_file", arguments: { path: "math.js", content: "bogus" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async () => ({ approved: false }),
    });

    let decision: string | undefined;
    let executed = false;
    // Deliberately doesn't name the file in the task text — this scenario is
    // about a model editing a path it never looked at, which the auto-read
    // feature (tested separately above) would otherwise short-circuit by
    // reading it before the first turn.
    for await (const event of session.run("apply the fix we discussed")) {
      if (event.type === "permission.request" && event.call.id === "c1") decision = event.decision;
      if (event.type === "tool.result" && event.call.id === "c1" && event.result.ok) executed = true;
    }

    check(
      "ACCEPT_EDITS still asks before editing a path never read this session",
      decision === "ASK" && !executed
    );
  }

  {
    const scratchPath = "safety-check-scratch.txt";
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: scratchPath } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: scratchPath, content: "hello" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    let decision: string | undefined;
    for await (const event of session.run("create scratch file")) {
      if (event.type === "permission.request" && event.call.id === "e1") decision = event.decision;
    }

    check("ACCEPT_EDITS allows editing a path that was read (even unsuccessfully) earlier this session", decision === "ALLOW");
    await fs.rm(path.join(workspaceRoot, scratchPath), { force: true });
  }
})();

console.log("\nA permission.request for edit_file carries a real diff:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    // math.js's real content: "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n"
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "math.js", content: "function add(a, b) {\n  return a + b + 1;\n}\nmodule.exports = { add };\n" } }],
        },
      },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN", // PLAN denies WRITE outright — the diff must still be computed and attached even when the decision ends up DENY, not just on ALLOW/ASK
    });

    let editEvent: AgentEvent | undefined;
    for await (const event of session.run("look at math.js")) {
      if (event.type === "permission.request" && event.call.id === "e1") editEvent = event;
    }

    check("the edit_file permission.request event has a diff attached", editEvent?.type === "permission.request" && Array.isArray(editEvent.diff));
    if (editEvent?.type === "permission.request" && editEvent.diff) {
      const removed = editEvent.diff.filter((c) => c.removed);
      const added = editEvent.diff.filter((c) => c.added);
      check("the diff shows the real old line as removed", removed.some((c) => c.value.includes("return a + b;")));
      check("the diff shows the real new line as added", added.some((c) => c.value.includes("return a + b + 1;")));
      check("unrelated unchanged lines aren't marked as changed", editEvent.diff.some((c) => !c.added && !c.removed && c.value.includes("module.exports")));
    }
    check("this is attached even though PLAN denies the edit outright", editEvent?.type === "permission.request" && editEvent.decision === "DENY");
  }

  {
    // A brand-new file (never read, doesn't exist on disk) — diffed against
    // nothing, so it should show as entirely added, not throw or omit the diff.
    const newFileContent = "export const x = 1;\n";
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e2", name: "edit_file", arguments: { path: "brand-new-file.ts", content: newFileContent } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    let editEvent: AgentEvent | undefined;
    for await (const event of session.run("create a new file")) {
      if (event.type === "permission.request" && event.call.id === "e2") editEvent = event;
    }

    check(
      "a brand-new file's diff shows the whole content as added, not an error",
      editEvent?.type === "permission.request" && editEvent.diff?.length === 1 && editEvent.diff[0]?.added === true && editEvent.diff[0]?.value === newFileContent
    );
  }

  {
    // Security audit finding (confirmed, medium): naive-workspace-check.
    // computeEditDiffForCall used its own inline path.resolve+startsWith
    // check instead of resolveWithinWorkspace (workspacePath.ts) -
    // editFileTool's own hardened check - so a symlink inside the
    // workspace pointing OUTSIDE it let this pre-approval diff computation
    // read and disclose that outside file's content, even for a call PLAN
    // denies outright.
    const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-diffescape-test-"));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-diffescape-outside-"));
    const secretPath = path.join(outsideDir, "secret.txt");
    await fs.writeFile(secretPath, "outside-secret-content\n", "utf-8");
    const linkPath = path.join(workspace, "escape-link");
    await fs.symlink(outsideDir, linkPath, "dir");

    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e3", name: "edit_file", arguments: { path: "escape-link/secret.txt", content: "owned\n" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot: workspace,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    let editEvent: AgentEvent | undefined;
    for await (const event of session.run("edit the symlinked file")) {
      if (event.type === "permission.request" && event.call.id === "e3") editEvent = event;
    }

    check(
      "a symlink escaping the workspace gets no diff at all, not the outside file's real content",
      editEvent?.type === "permission.request" && editEvent.diff === undefined
    );

    await fs.rm(linkPath, { force: true });
    await fs.rm(workspace, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
})();

console.log("\nedit_file with old_string/new_string resolves to a full write, end to end:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");
  const mathPath = path.join(workspaceRoot, "math.js");
  const originalMath = "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n";

  {
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "math.js", old_string: "return a + b;", new_string: "return a + b + 1;" } }],
        },
      },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix the bug in math.js")) events.push(event);

    const editResult = events.find((e) => e.type === "tool.result" && e.call.id === "e1");
    check("the targeted edit succeeds", editResult?.type === "tool.result" && editResult.result.ok === true);

    const editEvent = events.find((e) => e.type === "permission.request" && e.call.id === "e1");
    check(
      "the resolved diff reflects the real old/new lines, not the raw old_string/new_string fields",
      editEvent?.type === "permission.request" &&
        Array.isArray(editEvent.diff) &&
        editEvent.diff.some((c) => c.removed && c.value.includes("return a + b;")) &&
        editEvent.diff.some((c) => c.added && c.value.includes("return a + b + 1;"))
    );

    const written = await fs.readFile(mathPath, "utf-8");
    check(
      "the file on disk shows the targeted change with the rest of the file untouched",
      written === "function add(a, b) {\n  return a + b + 1;\n}\nmodule.exports = { add };\n"
    );

    await fs.writeFile(mathPath, originalMath, "utf-8");
  }

  {
    // old_string that doesn't match anything in the real file — must fail
    // CLOSED: no permission prompt at all, a tool error instead, and the
    // file on disk must be untouched.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [{ id: "e2", name: "edit_file", arguments: { path: "math.js", old_string: "this text is not in the file", new_string: "x" } }],
        },
      },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix a line that doesn't exist")) events.push(event);

    const permissionEvent = events.find((e) => e.type === "permission.request" && e.call.id === "e2");
    check("an unmatched old_string never reaches a permission prompt", permissionEvent === undefined);

    const toolResult = events.find((e) => e.type === "tool.result" && e.call.id === "e2");
    check(
      "it's reported as a tool error naming the real problem, instead of silently doing nothing",
      toolResult?.type === "tool.result" && toolResult.result.ok === false && String(toolResult.result.error ?? "").toLowerCase().includes("not found")
    );

    const untouched = await fs.readFile(mathPath, "utf-8");
    check("the file on disk is completely untouched", untouched === originalMath);
  }

  {
    // old_string that matches the file in more than one place, with no
    // replace_all — ambiguous, must also fail closed rather than guessing.
    await fs.writeFile(mathPath, "const x = 1;\nconst x = 1;\nconst x = 1;\n", "utf-8");
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [{ id: "e3", name: "edit_file", arguments: { path: "math.js", old_string: "const x = 1;", new_string: "const x = 2;" } }],
        },
      },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("make the ambiguous edit")) events.push(event);

    const permissionEvent = events.find((e) => e.type === "permission.request" && e.call.id === "e3");
    check("an ambiguous old_string never reaches a permission prompt either", permissionEvent === undefined);

    const toolResult = events.find((e) => e.type === "tool.result" && e.call.id === "e3");
    check(
      "it's reported as an ambiguous-match error",
      toolResult?.type === "tool.result" && toolResult.result.ok === false && String(toolResult.result.error ?? "").includes("3")
    );

    await fs.writeFile(mathPath, originalMath, "utf-8");
  }
})();

console.log("\nPartial hunk approval only rewrites the edit_file call's content, never the model's own turn history:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");
  // math.js's real content: "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n"

  {
    // Full approval (approvedHunkIds covers every hunk) writes the model's
    // original content completely unmodified, and emits no extra status line.
    const newContent = "function add(a, b) {\n  return a + b + 1;\n}\nmodule.exports = { add };\n";
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "math.js", content: newContent } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (call): Promise<PermissionResponse> => {
        if (call.name !== "edit_file") return { approved: true };
        return { approved: true }; // no approvedHunkIds — the common "approve everything" case
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix the bug")) events.push(event);
    check("a full approval writes the exact content the model proposed", (await fs.readFile(path.join(workspaceRoot, "math.js"), "utf-8")) === newContent);
    check("a full approval emits no partial-application status line", !events.some((e) => e.type === "status" && e.message.includes("Applying")));

    // Restore the fixture file for the next block/other test files.
    await fs.writeFile(path.join(workspaceRoot, "math.js"), "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n", "utf-8");
  }

  {
    // Partial approval (only some hunks) writes the correctly-merged
    // content, not the model's original full rewrite, and does emit the
    // status line naming how many of how many hunks were applied.
    const proposedContent = "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { subtractNotAdd };\n";
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "math.js", content: proposedContent } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (call): Promise<PermissionResponse> => {
        if (call.name !== "edit_file" || typeof call.arguments.path !== "string" || typeof call.arguments.content !== "string") {
          return { approved: true };
        }
        // Approve only the FIRST hunk (the body-logic change), reject the
        // second (the exports-name change) — simulates a user unchecking
        // one box in the real UI.
        const oldContent = "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n";
        const diff = computeFileDiff(oldContent, call.arguments.content);
        const segments = groupDiffIntoSegments(diff);
        const firstHunk = segments.find((s) => s.kind === "hunk");
        return { approved: true, approvedHunkIds: firstHunk?.kind === "hunk" ? [firstHunk.id] : [] };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix the bug")) events.push(event);
    const written = await fs.readFile(path.join(workspaceRoot, "math.js"), "utf-8");
    check(
      "a partial approval writes the merged content — the approved hunk applied, the rejected hunk left as it was",
      written === "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n"
    );
    check("a partial approval emits a status line naming how many of how many hunks were applied", events.some((e) => e.type === "status" && e.message.includes("Applying 1 of 2")));

    // Restore the fixture file.
    await fs.writeFile(path.join(workspaceRoot, "math.js"), "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n", "utf-8");
  }

  {
    // A deny response is completely unaffected — no hunk-selection logic
    // runs at all, the file is untouched.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "math.js", content: "anything" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const before = await fs.readFile(path.join(workspaceRoot, "math.js"), "utf-8");
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (): Promise<PermissionResponse> => ({ approved: false }),
    });

    for await (const _event of session.run("fix the bug")) {
      // drain
    }
    const after = await fs.readFile(path.join(workspaceRoot, "math.js"), "utf-8");
    check("a deny response leaves the file completely untouched", after === before);
  }
})();

console.log("\nCheckpoints — one per task, only in a real git workspace:");
await (async () => {
  const execFileAsync = promisify(execFile);
  const git = async (cwd: string, args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();

  // fixture-repo (used everywhere else in this file) is NOT its own git
  // repo — it's a plain subdirectory of this project's own repo, so running
  // checkpoint logic against it would create commits inside localagent's
  // REAL .git. A dedicated temp repo avoids that entirely.
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-checkpoint-test-"));
  await git(repo, ["init", "-q"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await fs.writeFile(path.join(repo, "app.js"), "console.log('v1');\n", "utf-8");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "initial"]);

  {
    // Two tool calls this task: a read (no checkpoint) then a write (checkpoint).
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "app.js" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "app.js", content: "console.log('v2');\n" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot: repo,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("bump the version string")) events.push(event);

    const checkpointEvents = events.filter((e) => e.type === "checkpoint.created");
    check("exactly one checkpoint.created event fires (not one per write, one per task)", checkpointEvents.length === 1);
    check("no checkpoint fires for the read_file call itself", events.findIndex((e) => e.type === "checkpoint.created") > events.findIndex((e) => e.type === "tool.start" && e.call.id === "r1"));
    check("session.getCheckpointHash() reflects the same hash the event carried", checkpointEvents[0]?.type === "checkpoint.created" && session.getCheckpointHash() === checkpointEvents[0].checkpointHash);

    // Full round trip: the edit actually applied, then reverting via the
    // real checkpoints module (not re-testing its internals, just proving
    // the hash captured here is a genuinely usable revert target) restores
    // the pre-task content.
    const afterEdit = await fs.readFile(path.join(repo, "app.js"), "utf-8");
    check("the edit actually applied to disk before revert", afterEdit === "console.log('v2');\n");

    const { revertToCheckpoint } = await import("../../checkpoints.js");
    const hash = session.getCheckpointHash();
    if (hash) await revertToCheckpoint(repo, hash);
    const afterRevert = await fs.readFile(path.join(repo, "app.js"), "utf-8");
    check("reverting to the session's captured checkpoint restores the pre-task content", afterRevert === "console.log('v1');\n");
  }

  {
    // A read-only task must never take a checkpoint at all.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r2", name: "read_file", arguments: { path: "app.js" } }] } },
      { turn: { type: "final", content: "it says v1" } },
    ];
    const session = new AgentSession({
      workspaceRoot: repo,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("what does app.js say")) events.push(event);
    check("a read-only task takes no checkpoint at all", !events.some((e) => e.type === "checkpoint.created"));
    check("a fresh session that only ever did a read-only task has no checkpoint (never set)", session.getCheckpointHash() === null);
  }

  {
    // A non-git workspace must silently get no checkpoint — not an error,
    // not a crash, the task just proceeds without one.
    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-nongit-test-"));
    await fs.writeFile(path.join(nonGitDir, "file.txt"), "hello\n", "utf-8");
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e3", name: "edit_file", arguments: { path: "file.txt", content: "hello v2\n" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot: nonGitDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      // edit_file on a path never read this session still gets ASKed even
      // in ACCEPT_EDITS (the read-before-write override tested earlier in
      // this file) — approve it so this block can focus purely on the
      // checkpoint behavior, not re-test that override.
      onApprovalNeeded: async () => ({ approved: true }),
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("edit the file")) events.push(event);
    check("a non-git workspace takes no checkpoint, and the write still succeeds normally", !events.some((e) => e.type === "checkpoint.created"));
    check("session.getCheckpointHash() stays null for a non-git workspace", session.getCheckpointHash() === null);
    const written = await fs.readFile(path.join(nonGitDir, "file.txt"), "utf-8");
    check("the edit itself still worked fine despite no checkpoint being possible", written === "hello v2\n");
    await fs.rm(nonGitDir, { recursive: true, force: true });
  }

  {
    // Functional-correctness audit finding (agent core High #2): a task
    // whose OWN checkpoint attempt fails (but still goes on to write real
    // changes) must not leave a PREVIOUS task's hash in place as the
    // "revert this task" target — that would silently discard more work
    // than the user asked for on revert. Task A succeeds and sets a real
    // checkpoint; task B's attempt is forced to fail (HEAD corrupted,
    // simulating a real git failure) while its own write still succeeds
    // (edit_file never touches git) — getCheckpointHash() must come back
    // null afterward, not task A's stale hash.
    const repo2 = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-checkpoint-stale-test-"));
    await git(repo2, ["init", "-q"]);
    await git(repo2, ["config", "user.email", "test@example.com"]);
    await git(repo2, ["config", "user.name", "Test"]);
    await fs.writeFile(path.join(repo2, "a.js"), "v1\n", "utf-8");
    await git(repo2, ["add", "-A"]);
    await git(repo2, ["commit", "-q", "-m", "initial"]);

    // One continuous script spanning both tasks — AgentSession.run()
    // resets this.opts.provider back to the ORIGINAL provider at the
    // start of every call (undoing any mid-task fallback swap from a
    // previous task), so swapping in a second MockProvider between tasks
    // doesn't work; a single provider instance's script naturally spans
    // multiple run() calls since its own step counter just keeps
    // incrementing regardless of which task logically owns each entry.
    const combinedScript: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "eA", name: "edit_file", arguments: { path: "a.js", content: "v2\n" } }] } },
      { turn: { type: "final", content: "task A done" } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "eB", name: "edit_file", arguments: { path: "b.js", content: "new file from task B\n" } }] } },
      { turn: { type: "final", content: "task B done" } },
    ];
    const session = new AgentSession({
      workspaceRoot: repo2,
      model: "mock",
      provider: new MockProvider(combinedScript),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async () => ({ approved: true }),
    });
    for await (const _event of session.run("task A")) {
      /* drain */
    }
    const hashAfterTaskA = session.getCheckpointHash();
    check("task A's checkpoint succeeded", typeof hashAfterTaskA === "string" && hashAfterTaskA.length > 0);

    // Corrupt HEAD so createCheckpoint's own `rev-parse HEAD` fails for
    // task B (the same failure path as "no commits yet") — isGitRepo()
    // still returns true (it doesn't read HEAD), so this is a faithful
    // real-world "checkpoint attempt failed, but write still succeeds"
    // scenario, not a mock.
    await fs.writeFile(path.join(repo2, ".git", "HEAD"), "corrupted\n", "utf-8");

    for await (const _event of session.run("task B")) {
      /* drain */
    }
    const writtenB = await fs.readFile(path.join(repo2, "b.js"), "utf-8").catch(() => null);
    check("task B's write still succeeded despite the checkpoint attempt failing", writtenB === "new file from task B\n");
    check(
      "getCheckpointHash() is now null, NOT task A's stale hash — 'revert this task' must not silently wipe out task A too",
      session.getCheckpointHash() === null
    );

    await fs.rm(repo2, { recursive: true, force: true });
  }

  await fs.rm(repo, { recursive: true, force: true });
})();

console.log("\nsetWorkspaceRoot/setPermissionMode update a live session in place:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const fixtureRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-test-"));
  const distinctFile = "only-in-tmp-dir.txt";
  await fs.writeFile(path.join(tmpDir, distinctFile), "hello from the new workspace", "utf-8");

  // First run(): read a file in the ORIGINAL workspace (fixture-repo/math.js).
  // setWorkspaceRoot/setPermissionMode fire between the two run() calls
  // (mirroring how the renderer only ever calls them between tasks, never
  // mid-run). Second run(): read, then edit, the NEW workspace's file —
  // ACCEPT_EDITS still requires a path be read this session before it'll
  // auto-approve editing it (see the ACCEPT_EDITS test above), so this reads
  // it first, same as a real model would.
  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "math.js" } }] } },
    { turn: { type: "final", content: "read the original workspace's file" } },
    { turn: { type: "tool_calls", toolCalls: [{ id: "c2", name: "read_file", arguments: { path: distinctFile } }] } },
    { turn: { type: "tool_calls", toolCalls: [{ id: "c3", name: "edit_file", arguments: { path: distinctFile, content: "edited" } }] } },
    { turn: { type: "final", content: "edited the new workspace's file" } },
  ];
  const session = new AgentSession({
    workspaceRoot: fixtureRoot,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "PLAN", // PLAN denies WRITE outright — the edit must not be reachable under the original mode
  });

  const firstEvents: AgentEvent[] = [];
  for await (const event of session.run("read math.js")) firstEvents.push(event);
  const readOk = firstEvents.find((e) => e.type === "tool.result" && e.call.name === "read_file");
  check("before any update, read_file resolves against the original workspace (fixture-repo)", readOk?.type === "tool.result" && readOk.result.ok === true);

  session.setWorkspaceRoot(tmpDir);
  session.setPermissionMode("ACCEPT_EDITS");

  const secondEvents: AgentEvent[] = [];
  for await (const event of session.run("edit the tmp-dir-only file")) secondEvents.push(event);
  const readNewOk = secondEvents.find((e) => e.type === "tool.result" && e.call.name === "read_file");
  const editResult = secondEvents.find((e) => e.type === "tool.result" && e.call.name === "edit_file");
  // permission.request fires for every tool call unconditionally (it carries
  // the decision, not just an "asking the user" signal) — the actual thing
  // to check is that this specific decision was ALLOW, not ASK/DENY.
  const editPermissionEvent = secondEvents.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
  check(
    "after setWorkspaceRoot, read_file resolves the NEW workspace's path — proving the workspace actually changed, not just that a stale reference happened to work",
    readNewOk?.type === "tool.result" && readNewOk.result.ok === true
  );
  check(
    "after setPermissionMode(ACCEPT_EDITS), editing a just-read path is auto-approved (decision ALLOW, not ASK)",
    editPermissionEvent?.type === "permission.request" &&
      editPermissionEvent.decision === "ALLOW" &&
      editResult?.type === "tool.result" &&
      editResult.result.ok === true
  );
  const writtenContent = await fs.readFile(path.join(tmpDir, distinctFile), "utf-8");
  check("the file on disk in the NEW workspace actually got edited", writtenContent === "edited");

  await fs.rm(tmpDir, { recursive: true, force: true });
})();

console.log("\nsetWorkspaceRoot clears a stale checkpoint hash (correctness audit: session Medium #3):");
await (async () => {
  // A checkpoint hash is a commit hash inside a SPECIFIC git repo — moving
  // to a different workspace mid-session (via "Edit settings…") without
  // clearing it would leave revertSessionCheckpoint trying to check out a
  // commit hash from the OLD repo inside the NEW one, which almost always
  // throws (unknown revision / not the right repo).
  const execFileAsync = promisify(execFile);
  const git = async (cwd: string, args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  const repoA = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-workspaceswitch-a-"));
  await git(repoA, ["init", "-q"]);
  await git(repoA, ["config", "user.email", "t@t.com"]);
  await git(repoA, ["config", "user.name", "T"]);
  await fs.writeFile(path.join(repoA, "a.txt"), "v1\n", "utf-8");
  await git(repoA, ["add", "-A"]);
  await git(repoA, ["commit", "-q", "-m", "initial"]);
  const repoB = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-workspaceswitch-b-"));

  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "a.txt", content: "v2\n" } }] } },
    { turn: { type: "final", content: "done" } },
  ];
  const session = new AgentSession({
    workspaceRoot: repoA,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "ACCEPT_EDITS",
    onApprovalNeeded: async () => ({ approved: true }),
  });
  for await (const _event of session.run("edit a.txt")) {
    /* drain */
  }
  check("a real checkpoint exists in repoA before switching workspace", typeof session.getCheckpointHash() === "string");

  session.setWorkspaceRoot(repoB);
  check("getCheckpointHash() is cleared to null after switching workspace — the old hash belongs to a different repo", session.getCheckpointHash() === null);

  await fs.rm(repoA, { recursive: true, force: true });
  await fs.rm(repoB, { recursive: true, force: true });
})();

console.log("\nsetWorkspaceRoot is a no-op on the checkpoint when the path hasn't actually changed (final-review finding I1):");
await (async () => {
  // renderer.ts's applySessionEdits ("Edit settings…") always passes
  // workspaceRoot to updateLiveSessionSettings, even when the user only
  // changed mode/planFirst and the path is identical to what it already
  // was — so setWorkspaceRoot gets called on every settings apply, not
  // just an actual workspace switch. Unconditionally clearing the
  // checkpoint there wiped Revert/"View changes" after a PLAIN mode
  // change, with no workspace switch involved at all.
  const execFileAsync = promisify(execFile);
  const git = async (cwd: string, args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-agent-workspace-samepath-"));
  await git(repo, ["init", "-q"]);
  await git(repo, ["config", "user.email", "t@t.com"]);
  await git(repo, ["config", "user.name", "T"]);
  await fs.writeFile(path.join(repo, "a.txt"), "v1\n", "utf-8");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "-q", "-m", "initial"]);

  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "a.txt", content: "v2\n" } }] } },
    { turn: { type: "final", content: "done" } },
  ];
  const session = new AgentSession({
    workspaceRoot: repo,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "ACCEPT_EDITS",
    onApprovalNeeded: async () => ({ approved: true }),
  });
  for await (const _event of session.run("edit a.txt")) {
    /* drain */
  }
  check("a real checkpoint exists before the settings apply", typeof session.getCheckpointHash() === "string");

  session.setWorkspaceRoot(repo); // identical path — simulates applySessionEdits' redundant pass-through
  check("the checkpoint survives setWorkspaceRoot when the path is unchanged", session.getCheckpointHash() !== null);

  await fs.rm(repo, { recursive: true, force: true });
})();

console.log("\nsetWorkspaceRoot never promotes hasWorkspace on a redundant same-path call (security-review finding: fail-open state drift):");
await (async () => {
  // The exact scenario the finding describes: a session starts with no real
  // workspace (hasWorkspace: false, the os.homedir() fallback). The
  // renderer's "Edit settings…" flow then applies a COMPLETELY unrelated
  // change (e.g. permission mode) but — per the I1 doc comment above —
  // always passes the session's CURRENT workspaceRoot through to
  // updateLiveSessionSettings regardless, which forwards it to
  // setWorkspaceRoot(path, true). If that unconditionally flips
  // hasWorkspace to true, a session that never had a real workspace
  // silently loses the no-workspace guard the moment the user opens
  // Settings and changes anything else — no folder was ever actually
  // chosen.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-hasworkspace-driftguard-"));
  const realDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-hasworkspace-realpick-"));

  // MockProvider consumes this script sequentially across BOTH run() calls
  // below, same as every other multi-task test in this file. Each task
  // needs its own trailing "final" entry too — the agent always calls the
  // provider once more after a tool-calls turn for the model's follow-up
  // response, whether or not the tool call was approved.
  const script: ChatResponse[] = [
    // Task 1 (after a redundant same-path setWorkspaceRoot call): must
    // still be refused.
    { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "index.html", content: "Hello, world!" } }] } },
    { turn: { type: "final", content: "Understood." } },
    // Task 2 (after a GENUINE path change): must now be allowed.
    {
      turn: {
        type: "tool_calls",
        toolCalls: [
          { id: "r1", name: "read_file", arguments: { path: "x.txt" } },
          { id: "e2", name: "edit_file", arguments: { path: "x.txt", content: "hi" } },
        ],
      },
    },
    { turn: { type: "final", content: "Done." } },
  ];
  const session = new AgentSession({
    workspaceRoot: tmpDir,
    hasWorkspace: false,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "ACCEPT_EDITS",
  });

  // Simulates updateLiveSessionSettings's redundant pass-through on an
  // unrelated edit: same path, hasWorkspace explicitly true (exactly what
  // sessionRegistry.ts's updateLiveSessionSettings always passes).
  session.setWorkspaceRoot(tmpDir, true);

  const events: AgentEvent[] = [];
  for await (const event of session.run("hello")) events.push(event);
  const permReq = events.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
  check(
    "a same-path settings re-send does NOT promote hasWorkspace — the guard still refuses a write",
    !!permReq && permReq.type === "permission.request" && permReq.decision === "DENY"
  );
  const written = await fs.readFile(path.join(tmpDir, "index.html"), "utf-8").catch(() => null);
  check("nothing got written as a result of the drift", written === null);

  // A GENUINE path change still correctly promotes hasWorkspace (the one
  // real way a user can leave chat-only mode: actually picking a folder).
  session.setWorkspaceRoot(realDir, true);
  const events2: AgentEvent[] = [];
  for await (const event of session.run("create x.txt")) events2.push(event);
  const permReq2 = events2.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
  check("an actual folder pick (a real path change) DOES promote hasWorkspace", !!permReq2 && permReq2.type === "permission.request" && permReq2.decision === "ALLOW");

  await fs.rm(tmpDir, { recursive: true, force: true });
  await fs.rm(realDir, { recursive: true, force: true });
})();

console.log("\nCorrective nudge — a 'create X' task answered with code-in-prose instead of a real edit_file call:");
await (async () => {
  // A throwaway temp dir, not fixture-repo — this scenario actually writes
  // a file, and fixture-repo is a real subdirectory of this project itself.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-nudge-test-"));

  {
    // The exact reported failure: a creation task, first answered with
    // fenced code and zero tool calls. Should get nudged once, then
    // (script's second entry) actually call edit_file and complete.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "Here's widget.js:\n```js\nconsole.log('hi');\n```" } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "widget.js" } },
            { id: "e1", name: "edit_file", arguments: { path: "widget.js", content: "console.log('hi');\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Created widget.js." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("create a new file called widget.js that logs hi")) {
      events.push(event);
    }

    const nudgeStatus = events.find((e) => e.type === "status" && e.message.includes("nudging the model"));
    check("a nudge status event fires exactly once", events.filter((e) => e.type === "status" && e.message.includes("nudging")).length === 1);
    check("the nudge event exists at all", !!nudgeStatus);
    const doneEvents = events.filter((e) => e.type === "done");
    check("the task still completes successfully after the nudge", doneEvents.length === 1 && doneEvents[0]?.type === "done" && doneEvents[0].success === true);
    const writtenContent = await fs.readFile(path.join(tmpDir, "widget.js"), "utf-8").catch(() => null);
    check("the file was actually written to disk on the second attempt", writtenContent === "console.log('hi');\n");
  }

  {
    // Not a creation task — a fenced code block in the final answer is a
    // completely normal way to answer "how does X work", so no nudge.
    const script: ChatResponse[] = [{ turn: { type: "final", content: "It works like this:\n```js\nfoo();\n```" } }];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("what does the foo function do")) {
      events.push(event);
    }
    check("a non-creation question with example code in the answer is never nudged", !events.some((e) => e.type === "status" && e.message.includes("nudging")));
    check("it completes normally on the first turn", events.filter((e) => e.type === "done").length === 1);
  }

  {
    // A real reported failure, live-tested: "write me a python code for
    // binary search" matches taskImpliesCreation's verb list ("write") but
    // never names or implies an actual file — the exact same distinction
    // this app's own system prompt (rule 11) already draws for prose vs.
    // file-creation requests. Answering with plain code in chat (like
    // Claude/ChatGPT would) must never be nudged toward edit_file here.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "Here's binary search:\n```python\ndef binary_search(arr, target):\n    pass\n```" } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("write me a python code for binary search p/s")) {
      events.push(event);
    }
    check(
      "a bare 'write me code' request with no file named is never nudged, even though 'write' matches the verb list",
      !events.some((e) => e.type === "status" && e.message.includes("nudging"))
    );
    const doneEvent = events.find((e) => e.type === "done");
    check("it completes successfully on the first turn, with the code shown in chat", doneEvent?.type === "done" && doneEvent.success === true);
  }

  {
    // The model DID try to write and was refused (PLAN mode denies WRITE
    // outright) — that's a real policy decision already surfaced to the
    // model, not the "never even tried" failure the nudge exists to catch.
    // Its next final answer (even with fenced code) must not be nudged again.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "widget2.js", content: "x\n" } }] } },
      { turn: { type: "final", content: "Can't write in PLAN mode, so here's what it would contain:\n```js\nx\n```" } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("create widget2.js")) {
      events.push(event);
    }
    check("a task where the model already attempted a write (denied) is not nudged again", !events.some((e) => e.type === "status" && e.message.includes("nudging")));
    check("it still completes", events.filter((e) => e.type === "done").length === 1);
  }

  {
    // A real reported failure: a MODIFICATION-phrased task (no "create/
    // build/add"-style verb at all) answered with fenced code and zero tool
    // calls, exactly like the creation case above. taskImpliesCreation's
    // verb whitelist must catch this phrasing too, not just literal
    // creation wording, or this exact bug resurfaces for the far more common
    // "change/update/fix existing code" task shape.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "Here's the updated route:\n```python\n@app.route('/x', methods=['POST'])\n```" } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "app.py" } },
            { id: "e1", name: "edit_file", arguments: { path: "app.py", content: "@app.route('/x', methods=['POST'])\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Changed it." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    await fs.writeFile(path.join(tmpDir, "app.py"), "@app.route('/x', methods=['GET'])\n", "utf-8");

    const events: AgentEvent[] = [];
    for await (const event of session.run("change the /x route in app.py from GET to POST")) {
      events.push(event);
    }
    check(
      "a modification-phrased task ('change...') answered with code-in-prose is nudged, same as a creation task",
      events.filter((e) => e.type === "status" && e.message.includes("nudging")).length === 1
    );
    const writtenContent = await fs.readFile(path.join(tmpDir, "app.py"), "utf-8").catch(() => null);
    check("the file was actually written after the nudge", writtenContent === "@app.route('/x', methods=['POST'])\n");
  }

  {
    // A real reported gap: wroteThisTask used to be "has any write EVER
    // happened this task" — permanently true the instant one file was
    // written, even successfully. A multi-file task that writes file 1
    // for real, then describes files 2 and 3 in prose in a LATER turn,
    // must still get nudged for those — an earlier success shouldn't
    // excuse later files never being written.
    const script: ChatResponse[] = [
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "index.html" } },
            { id: "e1", name: "edit_file", arguments: { path: "index.html", content: "<html></html>\n" } },
          ],
        },
      },
      {
        turn: {
          type: "final",
          content: "Here's style.css and app.js:\n```css\nbody {}\n```\n```js\nconsole.log('hi');\n```",
        },
      },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r2", name: "read_file", arguments: { path: "style.css" } },
            { id: "e2", name: "edit_file", arguments: { path: "style.css", content: "body {}\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Done." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("scaffold index.html, style.css, and app.js")) {
      events.push(event);
    }
    check(
      "a successful write to one file doesn't excuse later files described in prose from being nudged",
      events.filter((e) => e.type === "status" && e.message.includes("nudging")).length === 1
    );
    const styleWritten = await fs.readFile(path.join(tmpDir, "style.css"), "utf-8").catch(() => null);
    check("the second file was actually written after that nudge", styleWritten === "body {}\n");
  }

  {
    // A real reported failure, seen live: the model apologizes in prose
    // again instead of calling edit_file, EVEN after being nudged once.
    // A single nudge wasn't enough to get a reluctant/weak model to
    // comply — it now gets retried, with increasingly direct wording, up
    // to a small fixed limit (3 total attempts) before the task finally
    // gives up and fails honestly. This script apologizes twice in a row
    // (exhausting all 3 nudge attempts) before finally complying on the
    // last one, so this also proves the retried nudges aren't purely
    // cosmetic — the model DOES eventually call edit_file once it's
    // nudged enough times.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "Here's foo.py:\n```python\nprint('hi')\n```" } },
      { turn: { type: "final", content: "Sorry for the confusion — here's foo.py again:\n```python\nprint('hi')\n```" } },
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "foo.py" } },
            { id: "e1", name: "edit_file", arguments: { path: "foo.py", content: "print('hi')\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Created foo.py." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("create foo.py that prints hi")) {
      events.push(event);
    }
    const nudgeEvents = events.filter((e) => e.type === "status" && e.message.includes("nudging"));
    check("the model gets nudged twice before it finally complies on the third attempt", nudgeEvents.length === 2);
    const writtenContent = await fs.readFile(path.join(tmpDir, "foo.py"), "utf-8").catch(() => null);
    check("edit_file was actually called once the model finally complied", writtenContent === "print('hi')\n");
    const doneEvent = events.find((e) => e.type === "done");
    check("the task reports real success once edit_file actually ran", doneEvent?.type === "done" && doneEvent.success === true);
  }

  {
    // The model NEVER complies, even after all 3 nudge attempts are
    // exhausted — the task must still fail honestly (never a false
    // success), same principle as before, just at a higher retry count.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "Here's bar.py:\n```python\nprint('bye')\n```" } },
      { turn: { type: "final", content: "Sorry — here's bar.py again:\n```python\nprint('bye')\n```" } },
      { turn: { type: "final", content: "Apologies, one more time, bar.py:\n```python\nprint('bye')\n```" } },
      { turn: { type: "final", content: "I understand, but I was only explaining, nothing was written." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("create bar.py that prints bye")) {
      events.push(event);
    }
    check("exactly 3 nudge attempts fire, then the model is left alone", events.filter((e) => e.type === "status" && e.message.includes("nudging")).length === 3);
    const doneEvent = events.find((e) => e.type === "done");
    check(
      "a task where every nudge attempt was ignored reports success:false, not a false success",
      doneEvent?.type === "done" && doneEvent.success === false
    );
    const writtenContent = await fs.readFile(path.join(tmpDir, "bar.py"), "utf-8").catch(() => null);
    check("bar.py was never actually written", writtenContent === null);
  }

  await fs.rm(tmpDir, { recursive: true, force: true });
})();

console.log("\nAuto-verify after a successful edit:");
await (async () => {
  {
    // A workspace with a real, fast, dependency-free "npm test" script —
    // after the write succeeds and the model tries to finish, auto-verify
    // should inject a real run_command("npm test") call BEFORE the task is
    // allowed to complete, then give the model one more turn to react to
    // the real result. Security audit finding H3: "npm test" etc. classify
    // as SAFE_READ in permissions.ts, which would otherwise auto-run a
    // repo's own test script — arbitrary repo-defined code — with zero
    // approval; the first auto-verify each task is now forced through a
    // real ASK regardless of that classification (see
    // autoVerifyApprovedThisTask in agent.ts), so this session must supply
    // onApprovalNeeded to exercise the "approved" path.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-autoverify-test-"));
    await fs.writeFile(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(0)\"" } }),
      "utf-8"
    );

    const script: ChatResponse[] = [
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "math.js" } },
            { id: "e1", name: "edit_file", arguments: { path: "math.js", content: "module.exports = { add: (a, b) => a + b };\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Fixed the bug." } },
      { turn: { type: "final", content: "Confirmed — the test run passed." } },
    ];
    const approvalRequests: ToolCall[] = [];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async (call) => {
        approvalRequests.push(call);
        return { approved: true };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix the bug in math.js")) {
      events.push(event);
    }

    const verifyPermissionRequest = events.find((e) => e.type === "permission.request" && e.call.name === "run_command");
    check(
      "the first auto-verify this task is forced through a real ASK, not auto-ALLOW (security audit H3)",
      verifyPermissionRequest?.type === "permission.request" && verifyPermissionRequest.decision === "ASK"
    );
    check("onApprovalNeeded was actually called for the verify command", approvalRequests.some((c) => c.name === "run_command" && c.arguments.command === "npm test"));
    const verifyCall = events.find((e) => e.type === "tool.start" && e.call.name === "run_command");
    check("auto-verify injected a real run_command call after the write succeeded", !!verifyCall);
    check(
      "the injected call actually ran npm test",
      verifyCall?.type === "tool.start" && verifyCall.call.arguments.command === "npm test"
    );
    const verifyResult = events.find((e) => e.type === "tool.result" && e.call.name === "run_command");
    check("the auto-verify command actually succeeded (real exit code 0)", verifyResult?.type === "tool.result" && verifyResult.result.ok === true);
    const doneEvent = events.find((e) => e.type === "done");
    check(
      "the task's final summary reflects the model's turn AFTER seeing the verify result, not before",
      doneEvent?.type === "done" && doneEvent.success === true && doneEvent.summary === "Confirmed — the test run passed."
    );

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // A workspace with nothing recognizable — auto-verify must be a total
    // no-op, same behavior as before this feature existed.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-autoverify-none-test-"));
    const script: ChatResponse[] = [
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "notes.txt" } },
            { id: "e1", name: "edit_file", arguments: { path: "notes.txt", content: "hello\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "Done." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("write hello to notes.txt")) {
      events.push(event);
    }
    check(
      "no recognizable project means no run_command is ever injected",
      !events.some((e) => e.type === "tool.start" && e.call.name === "run_command")
    );
    check("the task still completes normally on its own final turn", events.filter((e) => e.type === "done").length === 1);

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // Security audit H3: a SECOND write-then-verify within the SAME task
    // must not ask again once the first one was approved — matching
    // checkpointAttemptedThisTask's own once-per-task granularity, so the
    // feature stays usable across an iterative editing task instead of
    // prompting on every single edit.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-autoverify-repeat-test-"));
    await fs.writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(0)\"" } }), "utf-8");

    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "a.js" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "a.js", content: "// v1\n" } }] } },
      { turn: { type: "final", content: "first fix" } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "e2", name: "edit_file", arguments: { path: "a.js", content: "// v2\n" } }] } },
      { turn: { type: "final", content: "second fix" } },
    ];
    let approvalCount = 0;
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async () => {
        approvalCount++;
        return { approved: true };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("fix a.js twice")) events.push(event);

    const verifyPermissionRequests = events.filter((e) => e.type === "permission.request" && e.call.name === "run_command");
    check("exactly 2 verify attempts happened (one per edit)", verifyPermissionRequests.length === 2);
    check("the first verify attempt was a real ASK", verifyPermissionRequests[0]?.type === "permission.request" && verifyPermissionRequests[0].decision === "ASK");
    check("the second verify attempt auto-allows without asking again, this same task", verifyPermissionRequests[1]?.type === "permission.request" && verifyPermissionRequests[1].decision === "ALLOW");
    check("onApprovalNeeded was only actually invoked once (not for the second, already-approved verify)", approvalCount === 1);

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // Security audit H3: if the user REJECTS the first auto-verify ask, the
    // repo's test script must never run.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-autoverify-rejected-test-"));
    await fs.writeFile(path.join(tmpDir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "node -e \"process.exit(0)\"" } }), "utf-8");

    const script: ChatResponse[] = [
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r1", name: "read_file", arguments: { path: "a.js" } },
            { id: "e1", name: "edit_file", arguments: { path: "a.js", content: "// v1\n" } },
          ],
        },
      },
      { turn: { type: "final", content: "done, verify was rejected" } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      onApprovalNeeded: async () => ({ approved: false }),
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("edit a.js")) events.push(event);

    check("no run_command ever actually executed", !events.some((e) => e.type === "tool.start" && e.call.name === "run_command"));
    const doneEvent = events.find((e) => e.type === "done");
    check("the task still completes (a rejected verify isn't a hard failure)", doneEvent?.type === "done" && doneEvent.success === true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // Final review Critical #2, confirmed live: the original H3 fix only
    // guarded auto-verify's OWN call site — a MODEL issuing
    // run_command("npm test") directly (e.g. via a prompt injection, or
    // just because it decided to) was still auto-ALLOWed with zero
    // approval in every mode, since classifyCommand still put it in
    // SAFE_READ. This proves the model's own direct call is now gated
    // exactly the same way, and shares the same once-per-task memo. Uses
    // DEFAULT mode specifically: AUTO_SAFE now auto-allows an exact
    // KNOWN_VERIFY_COMMANDS match outright (see permissions.ts), which
    // would skip the very ASK this test exists to prove happens.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-modelcall-projectscript-test-"));
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "npm test" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "c2", name: "run_command", arguments: { command: "npm test" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const approvalRequests: ToolCall[] = [];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (call) => {
        approvalRequests.push(call);
        return { approved: true };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("run the tests")) events.push(event);

    const permissionRequests = events.filter((e) => e.type === "permission.request" && e.call.name === "run_command");
    check("a model-issued run_command(\"npm test\") is forced through a real ASK in DEFAULT mode", permissionRequests[0]?.type === "permission.request" && permissionRequests[0].decision === "ASK");
    check("onApprovalNeeded was actually called for the model's own run_command", approvalRequests.length === 1);
    check("a SECOND model-issued run_command(\"npm test\") this same task auto-allows without asking again", permissionRequests[1]?.type === "permission.request" && permissionRequests[1].decision === "ALLOW");

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // Security audit finding (confirmed, high): projectScriptApprovedThisTask
    // reused the category-level approval from a PLAIN "npm test" for ANY
    // later command classifyCommand also puts in PROJECT_SCRIPT, with none
    // of the shell-metacharacter/escaping-argument checks SAFE_READ's own
    // auto-allow already gets. A model that gets one ordinary approval
    // could follow it with the same prefix plus an injected shell suffix
    // and have it run with zero further confirmation. The fix re-applies
    // those same checks before honoring the memo — this proves an injected
    // command is forced through a fresh ASK instead of silently reusing
    // the earlier approval, while a second call with the SAME exact safe
    // command still auto-allows (the memo isn't simply disabled outright).
    // Uses DEFAULT mode: see the previous test's own comment on why
    // AUTO_SAFE is no longer the right vehicle for "the first plain 'npm
    // test' is asked for normally".
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-projectscript-injection-test-"));
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "npm test" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "c2", name: "run_command", arguments: { command: "npm test; echo injected" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "c3", name: "run_command", arguments: { command: "npm test" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const approvalRequests: ToolCall[] = [];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (call) => {
        approvalRequests.push(call);
        return { approved: true };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("run the tests, then run them again with something else mixed in")) events.push(event);

    const permissionRequests = events.filter((e) => e.type === "permission.request" && e.call.name === "run_command");
    check("the first plain 'npm test' is asked for normally", permissionRequests[0]?.type === "permission.request" && permissionRequests[0].decision === "ASK");
    check(
      "a later command with an injected shell suffix is NOT auto-allowed by the earlier approval, even though classifyCommand still calls it PROJECT_SCRIPT",
      permissionRequests[1]?.type === "permission.request" && permissionRequests[1].decision === "ASK"
    );
    check(
      "a third, exactly-the-same-safe-command call still auto-allows — the fix narrows the memo, it doesn't disable it",
      permissionRequests[2]?.type === "permission.request" && permissionRequests[2].decision === "ALLOW"
    );
    check("the user was actually asked about the injected command, not silently bypassed", approvalRequests.some((c) => c.arguments.command === "npm test; echo injected"));

    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  {
    // Code-review finding: the metacharacter/escaping-argument checks
    // above (hasShellMetacharacters/hasEscapingArguments) catch shell
    // injection but not FLAG injection — "pytest -p evilplugin" has no
    // shell metacharacters and no escaping-argument shape, yet loads an
    // arbitrary pytest plugin (arbitrary Python code) by flag alone, and
    // still classifies as PROJECT_SCRIPT. The fix replaces those two
    // heuristic checks with an exact match against KNOWN_VERIFY_COMMANDS
    // — this proves a flag-injected variant is forced through a fresh ASK
    // even though it trips neither of the old heuristics, while an exact
    // repeat of the SAME safe command still auto-allows.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-projectscript-flaginjection-test-"));
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "pytest" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "c2", name: "run_command", arguments: { command: "pytest -p evilplugin" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "c3", name: "run_command", arguments: { command: "pytest" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const approvalRequests: ToolCall[] = [];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "DEFAULT",
      onApprovalNeeded: async (call) => {
        approvalRequests.push(call);
        return { approved: true };
      },
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("run pytest, then run it again with a plugin flag")) events.push(event);

    const permissionRequests = events.filter((e) => e.type === "permission.request" && e.call.name === "run_command");
    check("the first plain 'pytest' is asked for normally", permissionRequests[0]?.type === "permission.request" && permissionRequests[0].decision === "ASK");
    check(
      "a later flag-injected variant is NOT auto-allowed by the earlier approval — neither hasShellMetacharacters nor hasEscapingArguments would have caught this",
      permissionRequests[1]?.type === "permission.request" && permissionRequests[1].decision === "ASK"
    );
    check(
      "a third, exactly-the-same-safe-command call still auto-allows — the fix narrows the memo to an exact match, it doesn't disable it",
      permissionRequests[2]?.type === "permission.request" && permissionRequests[2].decision === "ALLOW"
    );
    check("the user was actually asked about the flag-injected command, not silently bypassed", approvalRequests.some((c) => c.arguments.command === "pytest -p evilplugin"));

    await fs.rm(tmpDir, { recursive: true, force: true });
  }
})();

console.log("\nAUTO_SAFE mode auto-allows a model-issued run_command exactly matching KNOWN_VERIFY_COMMANDS, with no approval at all:");
await (async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-autosafe-projectscript-test-"));
  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "npm test" } }] } },
    { turn: { type: "final", content: "done" } },
  ];
  const approvalRequests: ToolCall[] = [];
  const session = new AgentSession({
    workspaceRoot: tmpDir,
    model: "mock",
    provider: new MockProvider(script),
    tools: defaultToolRegistry(),
    permissionMode: "AUTO_SAFE",
    onApprovalNeeded: async (call) => {
      approvalRequests.push(call);
      return { approved: true };
    },
  });

  const events: AgentEvent[] = [];
  for await (const event of session.run("run the tests")) events.push(event);

  const permissionRequests = events.filter((e) => e.type === "permission.request" && e.call.name === "run_command");
  check("the permission.request event itself already carries decision ALLOW, no ASK ever surfaced", permissionRequests[0]?.type === "permission.request" && permissionRequests[0].decision === "ALLOW");
  check("onApprovalNeeded was never called at all — this mode's whole point is not interrupting for it", approvalRequests.length === 0);
  check("the command actually ran", events.some((e) => e.type === "tool.start" && e.call.name === "run_command"));

  await fs.rm(tmpDir, { recursive: true, force: true });
})();

console.log("\nFallback to another configured provider on a retryable error:");
await (async () => {
  const failingScript: MockScriptEntry[] = [{ throws: new ProviderChatError("rate limited", { status: 429, retryable: true }) }];
  const fallbackScript: ChatResponse[] = [{ turn: { type: "final", content: "done via fallback" } }];
  const failingProvider = new MockProvider(failingScript);
  const fallbackProvider = new MockProvider(fallbackScript);

  const session = new AgentSession({
    workspaceRoot: os.tmpdir(),
    model: "primary-model",
    provider: failingProvider,
    providerLabel: "Primary (Anthropic)",
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    fallbackProviders: [{ provider: fallbackProvider, model: "fallback-model", label: "Fallback (Gemini)" }],
  });

  const events: AgentEvent[] = [];
  for await (const event of session.run("say hi")) {
    events.push(event);
  }

  const switchEvent = events.find((e) => e.type === "status" && e.message.includes("Fallback (Gemini)"));
  check("a status event announces the switch to the fallback provider", switchEvent !== undefined);
  check("the task completes successfully after falling back", events.some((e) => e.type === "done" && e.success === true));
  check("the fallback provider is the one that actually produced the final answer", fallbackProvider.receivedRequests.length === 1);
})();

console.log("\nA non-retryable error does NOT trigger fallback:");
await (async () => {
  const script: MockScriptEntry[] = [{ throws: new ProviderChatError("bad api key", { status: 401, retryable: false }) }];
  const failingProvider = new MockProvider(script);
  const fallbackProvider = new MockProvider([{ turn: { type: "final", content: "should never be reached" } }]);

  const session = new AgentSession({
    workspaceRoot: os.tmpdir(),
    model: "primary-model",
    provider: failingProvider,
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    fallbackProviders: [{ provider: fallbackProvider, model: "fallback-model", label: "Fallback (Gemini)" }],
  });

  const events: AgentEvent[] = [];
  for await (const event of session.run("say hi")) {
    events.push(event);
  }

  check("the task fails instead of falling back", events.some((e) => e.type === "done" && e.success === false));
  check("the fallback provider was never called for a non-retryable error", fallbackProvider.receivedRequests.length === 0);
})();

console.log("\nFallback exhaustion fails cleanly instead of looping:");
await (async () => {
  const script: MockScriptEntry[] = [{ throws: new ProviderChatError("rate limited", { status: 429, retryable: true }) }];
  const onlyProvider = new MockProvider(script);

  const session = new AgentSession({
    workspaceRoot: os.tmpdir(),
    model: "primary-model",
    provider: onlyProvider,
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    fallbackProviders: [],
  });

  const events: AgentEvent[] = [];
  for await (const event of session.run("say hi")) {
    events.push(event);
  }

  check("the task fails cleanly when there's no fallback left", events.some((e) => e.type === "done" && e.success === false));
  check("exactly one error event fires, not a hang or a loop", events.filter((e) => e.type === "error").length === 1);
})();

console.log("\nA fallback switch does not persist into the session's next task:");
await (async () => {
  const primaryScript: MockScriptEntry[] = [
    { throws: new ProviderChatError("rate limited", { status: 429, retryable: true }) },
    { turn: { type: "final", content: "second task done on primary" } },
  ];
  const fallbackScript: ChatResponse[] = [{ turn: { type: "final", content: "done via fallback" } }];
  const primaryProvider = new MockProvider(primaryScript);
  const fallbackProvider = new MockProvider(fallbackScript);

  const session = new AgentSession({
    workspaceRoot: os.tmpdir(),
    model: "primary-model",
    provider: primaryProvider,
    providerLabel: "Primary (Anthropic)",
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    fallbackProviders: [{ provider: fallbackProvider, model: "fallback-model", label: "Fallback (Gemini)" }],
  });

  for await (const _event of session.run("say hi")) {
    // drain task 1 — expected to fall back
  }
  check("task 1 falls back as usual", fallbackProvider.receivedRequests.length === 1);

  const secondTaskEvents: AgentEvent[] = [];
  for await (const event of session.run("say hi again")) {
    secondTaskEvents.push(event);
  }

  check(
    "task 2 is asked of the original primary provider, not the fallback",
    primaryProvider.receivedRequests.length === 2
  );
  check("task 2 does not re-use the already-consumed fallback provider", fallbackProvider.receivedRequests.length === 1);
  check("task 2 completes successfully on the restored primary", secondTaskEvents.some((e) => e.type === "done" && e.success === true));
})();

console.log("\nPlan first — a task's first turn held for approval before anything runs:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    // Approved: the exact same tool_calls response the model already
    // produced gets executed — no re-fetch from the provider.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      { turn: { type: "final", content: "It adds two numbers." } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
      planFirst: true,
      onPlanApprovalNeeded: async () => true,
    });

    const events: AgentEvent[] = [];
    // Deliberately doesn't name a real file — this is testing planFirst's
    // gate on the model's OWN first turn, not autoReadNamedFiles' separate
    // pre-loop grounding step (which runs before the turn loop and isn't
    // gated by planFirst at all — a task that names a real file would
    // trigger its own tool.start before the model's turn even happens,
    // which is correct but would make this specific ordering assertion
    // meaningless).
    for await (const event of session.run("look at a file and tell me what it does")) events.push(event);

    const planIndex = events.findIndex((e) => e.type === "plan.proposed");
    const toolStartIndex = events.findIndex((e) => e.type === "tool.start");
    check("a plan.proposed event fires", planIndex !== -1);
    check(
      "the proposed plan carries the exact tool call the model produced",
      events[planIndex]?.type === "plan.proposed" &&
        events[planIndex].plan.kind === "tool_calls" &&
        events[planIndex].plan.toolCalls[0]?.name === "read_file"
    );
    check("the plan is shown BEFORE any tool actually starts", planIndex < toolStartIndex);
    check("approving still executes the proposed call (real read, no re-fetch)", toolStartIndex !== -1);
    check("the task completes normally after an approved plan", events.some((e) => e.type === "done" && e.success === true));
  }

  {
    // Rejected: nothing from that turn ever executes.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "should-not-exist.txt", content: "x" } }] } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
      planFirst: true,
      onPlanApprovalNeeded: async () => false,
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("create should-not-exist.txt")) events.push(event);

    check("a rejected plan never starts any tool", !events.some((e) => e.type === "tool.start"));
    check(
      "the task ends with success:false and a clear summary",
      events.some((e) => e.type === "done" && e.success === false && e.summary === "Plan rejected — nothing was changed.")
    );
    const fileExists = await fs
      .access(path.join(workspaceRoot, "should-not-exist.txt"))
      .then(() => true)
      .catch(() => false);
    check("the file the rejected plan would have created was never written", !fileExists);
  }

  {
    // A plain text answer as the "plan", also approvable.
    const script: ChatResponse[] = [{ turn: { type: "final", content: "It's just a sum function." } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
      planFirst: true,
      onPlanApprovalNeeded: async () => true,
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("what does math.js do, briefly")) events.push(event);

    const plan = events.find((e) => e.type === "plan.proposed");
    check(
      "a text-only first turn is proposed as a text-kind plan",
      plan?.type === "plan.proposed" && plan.plan.kind === "text" && plan.plan.content === "It's just a sum function."
    );
    check("approving a text plan still completes the task normally", events.some((e) => e.type === "done" && e.success === true));
  }

  {
    // planFirst off (the default) — completely unaffected, exactly as
    // every other test in this file already assumes.
    const script: ChatResponse[] = [{ turn: { type: "final", content: "done" } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("anything")) events.push(event);
    check("planFirst defaults to off — no plan.proposed event without opting in", !events.some((e) => e.type === "plan.proposed"));
  }

  {
    // Only turn 1 is gated — a second turn in the same task runs normally.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "r1", name: "read_file", arguments: { path: "math.js" } }] } },
      { turn: { type: "tool_calls", toolCalls: [{ id: "r2", name: "read_file", arguments: { path: "math.js" } }] } },
      { turn: { type: "final", content: "done" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
      planFirst: true,
      onPlanApprovalNeeded: async () => true,
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("read math.js twice")) events.push(event);
    check("only one plan.proposed fires for a multi-turn task — turn 2 is never re-gated", events.filter((e) => e.type === "plan.proposed").length === 1);
  }

  {
    // Per-task, not per-session: a second run() call on the same session
    // gates its own first turn too.
    const script: ChatResponse[] = [
      { turn: { type: "final", content: "first answer" } },
      { turn: { type: "final", content: "second answer" } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
      planFirst: true,
      onPlanApprovalNeeded: async () => true,
    });

    const firstEvents: AgentEvent[] = [];
    for await (const event of session.run("first task")) firstEvents.push(event);
    const secondEvents: AgentEvent[] = [];
    for await (const event of session.run("second task")) secondEvents.push(event);

    check("the first task's first turn is gated", firstEvents.some((e) => e.type === "plan.proposed"));
    check("a second, separate task is gated again too — planProposedThisTask resets per task", secondEvents.some((e) => e.type === "plan.proposed"));
  }
})();

console.log("\nAttachments thread through to the first pushed message:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    const script: ChatResponse[] = [{ turn: { type: "final", content: "got it" } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    for await (const _event of session.run("look at this", {
      images: [{ name: "a.png", mediaType: "image/png", dataBase64: "abc123" }],
      textAttachments: [{ name: "b.txt", content: "hello" }],
    })) {
      // draining the generator is enough — the assertion below reads the session's own history
    }

    const messages = session.getMessages();
    const firstUserMessage = messages.find((m) => m.role === "user");
    check("the first user message carries the images unchanged", firstUserMessage?.images?.[0]?.name === "a.png" && firstUserMessage?.images?.[0]?.dataBase64 === "abc123");
    check("the first user message carries the textAttachments unchanged", firstUserMessage?.textAttachments?.[0]?.content === "hello");
  }

  {
    // Attachment-only messages (empty task text) must thread through
    // run() unchanged too — the composer allows sending with just
    // attachments and no typed text (see renderer.ts's runTaskBtn guard).
    const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });

    for await (const _event of session.run("", {
      images: [{ name: "c.png", mediaType: "image/png", dataBase64: "xyz" }],
    })) {
      // draining the generator is enough — the assertion below reads the session's own history
    }

    const messages = session.getMessages();
    const firstUserMessage = messages.find((m) => m.role === "user");
    check("an attachment-only message (empty task text) still carries the images", firstUserMessage?.content === "" && firstUserMessage?.images?.[0]?.name === "c.png");
  }

  {
    // No attachments passed at all — the existing zero-argument call
    // shape from every other test in this file must still work exactly
    // as before (images/textAttachments simply absent, not undefined
    // fields sitting on the message).
    const script: ChatResponse[] = [{ turn: { type: "final", content: "ok" } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });
    for await (const _event of session.run("no attachments here")) {
      // drain
    }
    const firstUserMessage = session.getMessages().find((m) => m.role === "user");
    check("run() with no second argument still works, with no images field", firstUserMessage?.images === undefined);
    check("run() with no second argument still works, with no textAttachments field", firstUserMessage?.textAttachments === undefined);
  }
})();

console.log("\nToken usage — reported per turn when the provider's response carries it:");
await (async () => {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  {
    const script: ChatResponse[] = [{ turn: { type: "final", content: "done" }, usage: { inputTokens: 1200, outputTokens: 340 } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "claude-sonnet-5",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("a task")) events.push(event);
    const usageEvent = events.find((e) => e.type === "usage");
    check("a response carrying usage yields a usage event", usageEvent !== undefined);
    check(
      "the usage event carries the model id and the exact token counts the response reported",
      JSON.stringify(usageEvent) === JSON.stringify({ type: "usage", model: "claude-sonnet-5", inputTokens: 1200, outputTokens: 340 })
    );
  }

  {
    // A provider that doesn't report usage (MockProvider's default script
    // entries, the embedded/OpenAI-compatible providers in real use) must
    // never yield a usage event — this event is opt-in, not synthesized.
    const script: ChatResponse[] = [{ turn: { type: "final", content: "done" } }];
    const session = new AgentSession({
      workspaceRoot,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "PLAN",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("a task")) events.push(event);
    check("a response with no usage field yields no usage event", events.every((e) => e.type !== "usage"));
  }

  {
    // A multi-turn task (tool call, then a final answer) reports usage for
    // EACH turn separately, not just the last one — every real API call
    // costs tokens, whether or not its turn type gates on anything.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "math.js" } }] }, usage: { inputTokens: 500, outputTokens: 60 } },
      { turn: { type: "final", content: "it adds two numbers" }, usage: { inputTokens: 700, outputTokens: 90 } },
    ];
    const session = new AgentSession({
      workspaceRoot,
      model: "claude-haiku-4-5",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("what does add() do")) events.push(event);
    const usageEvents = events.filter((e) => e.type === "usage");
    check("a two-turn task reports usage twice, once per turn", usageEvents.length === 2);
    check(
      "the two usage events carry each turn's own token counts, not a running total",
      JSON.stringify(usageEvents) ===
        JSON.stringify([
          { type: "usage", model: "claude-haiku-4-5", inputTokens: 500, outputTokens: 60 },
          { type: "usage", model: "claude-haiku-4-5", inputTokens: 700, outputTokens: 90 },
        ])
    );
  }
})();

console.log("\nNo folder open and the task needs files (the 3B-model report: three futile nudges, then a misleading failure):");
{
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-no-folder-msg-"));
  const code = "Here is the code:\n\n```python\nprint('hi')\n```\n";
  const make = (script: ChatResponse[]) =>
    new AgentSession({ workspaceRoot: tmpDir, hasWorkspace: false, model: "mock", provider: new MockProvider(script), tools: defaultToolRegistry(), permissionMode: "DEFAULT" });
  {
    const provider = new MockProvider([{ turn: { type: "final", content: code } }]);
    const session = new AgentSession({ workspaceRoot: tmpDir, hasWorkspace: false, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "DEFAULT" });
    const events: AgentEvent[] = [];
    for await (const e of session.run("write me a python script for a movie website, write all the files needed")) events.push(e);
    check("the model is not nudged to call edit_file", !events.some((e) => e.type === "status" && /nudging/i.test(e.message)));
    check("only one model call is made", provider.receivedRequests.length === 1);
    check("the code it wrote is shown", events.some((e) => e.type === "text" && e.text.includes("print('hi')")));
    check("the person is told to choose a folder", events.some((e) => e.type === "status" && e.message === NO_FOLDER_NOTE));
    const done = events.find((e) => e.type === "done");
    check("the code was given as an answer, so the task is not reported as failed", done?.type === "done" && done.success === true);
  }
  {
    const session = make([
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "app.py", content: "x" } }] } },
      { turn: { type: "final", content: "I'm sorry, but I can't assist with that request." } },
    ]);
    const events: AgentEvent[] = [];
    for await (const e of session.run("create a flask app with app.py")) events.push(e);
    const done = events.find((e) => e.type === "done");
    check("a refused write ends the task as failed", done?.type === "done" && done.success === false);
    check("the summary names the real reason", done?.type === "done" && done.summary.includes("No folder is open") && done.summary.includes("Nothing was changed"));
    check("the person is told to choose a folder", events.some((e) => e.type === "status" && e.message === NO_FOLDER_NOTE));
  }
  {
    const session = make([{ turn: { type: "final", content: code } }]);
    const events: AgentEvent[] = [];
    for await (const e of session.run("explain what a python script is")) events.push(e);
    check("a task that does not ask for files gets no folder note", !events.some((e) => e.type === "status" && e.message === NO_FOLDER_NOTE));
  }
  {
    const provider = new MockProvider([{ turn: { type: "final", content: code } }, { turn: { type: "final", content: "ok" } }]);
    const session = new AgentSession({ workspaceRoot: tmpDir, hasWorkspace: true, model: "mock", provider, tools: defaultToolRegistry(), permissionMode: "DEFAULT" });
    const events: AgentEvent[] = [];
    for await (const e of session.run("write me a python script, write all the files needed")) events.push(e);
    check("with a folder open the nudge still fires (unchanged)", events.some((e) => e.type === "status" && /nudging/i.test(e.message)));
    check("with a folder open there is no folder note", !events.some((e) => e.type === "status" && e.message === NO_FOLDER_NOTE));
  }
  await fs.rm(tmpDir, { recursive: true, force: true });
}

console.log("\nNo workspace selected — chat-only guard (real bug report: a plain \"hello\" with no folder chosen got an edit_file call proposed and approved into the home directory):");
{
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-no-workspace-test-"));

  {
    // The exact reported shape: the model's very first turn is a tool call
    // that writes a file, even though the task itself (a greeting) implies
    // nothing of the kind — ACCEPT_EDITS is used so the test is maximally
    // strict: even a mode that would normally auto-ALLOW a write must still
    // refuse it when hasWorkspace is false.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "e1", name: "edit_file", arguments: { path: "index.html", content: "Hello, world!" } }] } },
      { turn: { type: "final", content: "Done." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      hasWorkspace: false,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });

    const events: AgentEvent[] = [];
    for await (const event of session.run("hello their!")) events.push(event);

    check("an edit_file call is never actually started/executed", !events.some((e) => e.type === "tool.start" && e.call.name === "edit_file"));
    const permReq = events.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
    check("the call is reported DENIED rather than silently dropped", !!permReq && permReq.type === "permission.request" && permReq.decision === "DENY");
    check("no diff is computed/shown for a path that was never really chosen", !!permReq && permReq.type === "permission.request" && !("diff" in permReq));
    const writtenContent = await fs.readFile(path.join(tmpDir, "index.html"), "utf-8").catch(() => null);
    check("nothing was actually written to disk", writtenContent === null);
    const toolReply = session.getMessages().find((m) => m.role === "tool" && m.tool_call_id === "e1");
    check(
      "the model is told explicitly why, so it can explain to the user",
      !!toolReply && toolReply.role === "tool" && JSON.parse(toolReply.content).error.includes("No workspace is open")
    );
    const doneEvents = events.filter((e) => e.type === "done");
    check("the task still completes normally instead of hanging/crashing", doneEvents.length === 1 && doneEvents[0]?.type === "done" && doneEvents[0].success === true);
  }

  {
    // EXECUTE-permission tools (run_command) are covered by the same
    // guard, not just WRITE — a hallucinated shell command is at least as
    // dangerous as a hallucinated file write.
    const script: ChatResponse[] = [{ turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "run_command", arguments: { command: "echo hi" } }] } }];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      hasWorkspace: false,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("hi")) events.push(event);
    check("run_command is refused the same way edit_file is", !events.some((e) => e.type === "tool.start" && e.call.name === "run_command"));
  }

  {
    // With no folder chosen the workspace is the person's home folder. The tools that read files
    // are refused there, so the model cannot read, list or search the whole home folder unasked.
    const script: ChatResponse[] = [
      { turn: { type: "tool_calls", toolCalls: [{ id: "l1", name: "list_directory", arguments: {} }] } },
      { turn: { type: "final", content: "I could not look." } },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      hasWorkspace: false,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("what's in my directory")) events.push(event);
    check("a file-reading tool (list_directory) is refused with no workspace selected", !events.some((e) => e.type === "tool.start" && e.call.name === "list_directory") && events.some((e) => e.type === "permission.request" && e.call.name === "list_directory" && e.decision === "DENY"));
    const refusal = session.getMessages().find((m) => m.role === "tool" && m.name === "list_directory");
    check("the model is told to choose a folder", !!refusal && refusal.content.includes("No folder is open") && refusal.content.includes("Choose a folder"));
  }

  {
    // Regression safety: every existing caller omits hasWorkspace entirely
    // (a real chosen workspace) — the exact same read-then-edit shape (the
    // nudge test above's own pattern, so edit_file is grounded in a prior
    // read_file and isn't downgraded to ASK by the unrelated
    // "never auto-apply an ungrounded rewrite" check) must behave exactly
    // as before (auto-ALLOW in ACCEPT_EDITS, file actually written),
    // proving this guard is additive, not a behavior change for sessions
    // that do have a real workspace.
    const script: ChatResponse[] = [
      {
        turn: {
          type: "tool_calls",
          toolCalls: [
            { id: "r2", name: "read_file", arguments: { path: "hello.txt" } },
            { id: "e2", name: "edit_file", arguments: { path: "hello.txt", content: "hi" } },
          ],
        },
      },
    ];
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      model: "mock",
      provider: new MockProvider(script),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });
    const events: AgentEvent[] = [];
    for await (const event of session.run("create hello.txt")) events.push(event);
    const permReq = events.find((e) => e.type === "permission.request" && e.call.name === "edit_file");
    check("with a real workspace (hasWorkspace omitted), the same call is still auto-ALLOWED as before", !!permReq && permReq.type === "permission.request" && permReq.decision === "ALLOW");
    const writtenContent = await fs.readFile(path.join(tmpDir, "hello.txt"), "utf-8").catch(() => null);
    check("and the file is actually written, unaffected by the new guard", writtenContent === "hi");
  }

  {
    // The system prompt itself carries the chat-only note when there's no
    // real workspace, as defense-in-depth for models that do follow prose
    // instructions (the guard above is what protects against ones that
    // don't).
    const session = new AgentSession({
      workspaceRoot: tmpDir,
      hasWorkspace: false,
      model: "mock",
      provider: new MockProvider([{ turn: { type: "final", content: "hi" } }]),
      tools: defaultToolRegistry(),
      permissionMode: "ACCEPT_EDITS",
    });
    const systemMessage = session.getMessages()[0];
    check(
      "the system prompt tells the model it's chat-only with no workspace open",
      !!systemMessage && systemMessage.role === "system" && systemMessage.content.includes("chat-only") && systemMessage.content.includes("do not call edit_file")
    );
  }
}

console.log("\nAgent loop (scripted debug-fix scenario):");
{
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const workspaceRoot = path.resolve(__dirname, "..", "..", "..", "fixture-repo");

  const script: ChatResponse[] = [
    { turn: { type: "tool_calls", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "math.js" } }] } },
    { turn: { type: "final", content: "Looks fine, no changes needed." } },
  ];

  const provider = new MockProvider(script);
  const session = new AgentSession({
    workspaceRoot,
    model: "mock",
    provider,
    tools: defaultToolRegistry(),
    permissionMode: "PLAN",
    onApprovalNeeded: async () => ({ approved: false }),
  });

  let sawReadOk = false;
  let finished = false;
  let success = false;

  (async () => {
    for await (const event of session.run("Look at math.js")) {
      if (event.type === "tool.result" && event.call.name === "read_file") sawReadOk = event.result.ok;
      if (event.type === "done") {
        finished = true;
        success = event.success;
      }
    }
  })().then(() => {
    check("PLAN-mode session read the file successfully", sawReadOk);
    check("PLAN-mode session completed", finished && success);

    console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
    process.exit(failures === 0 ? 0 : 1);
  });
}
