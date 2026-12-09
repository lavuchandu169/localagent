#!/usr/bin/env node
// Runs the agent against a REAL model on a small fixture project and checks
// the results against facts the model cannot change. It needs a model, so it
// is not part of `npm test`. Run it before a release, or after a change to
// the agent loop, the prompts or the default model.
//
//   npm run build
//   npm run eval:real -- embedded:qwen-coder-3b
//   npm run eval:real -- "server:http://localhost:8089/v1|qwen7b" fix,count
//   npm run eval:real -- embedded:qwen-coder-3b --out report.json
//
// Target: embedded:<model id> (downloads the model on first use), or
// server:<base url>|<model name> for any OpenAI-compatible server.
// Scenarios (default: all except the opt-in ones, which a small model is known to fail; name them to run): instructions, find, fix, count, retry, compact.
// Exit code: 0 when every scenario passes, 1 when one fails, 2 for a usage
// or start-up problem.
//
// The agent runs in a throw-away copy of the fixture. Only file edits there and
// the project's own test command are approved; every other request is refused
// and shown as "refused" in the output.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildFixture, SCENARIOS, isSafeForEval } from "./real-model-eval-scenarios.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = process.env.LA_DIST ?? path.join(ROOT, "dist");
const TURN_LIMIT_MS = Number(process.env.LA_EVAL_TURN_LIMIT_MS ?? 300_000);

function usage(code, message) {
  if (message) console.error(message + "\n");
  console.error("usage: node scripts/real-model-eval.mjs <embedded:<model id> | server:<base url>|<model>> [scenario,scenario] [--out file.json] [--verbose]");
  console.error(`scenarios: ${Object.keys(SCENARIOS).join(", ")}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outFile = outIndex >= 0 ? args.splice(outIndex, 2)[1] : null;
const verboseIndex = args.indexOf("--verbose");
const verbose = verboseIndex >= 0;
if (verbose) args.splice(verboseIndex, 1);
const [target, only] = args;
if (!target) usage(2);
const names = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : Object.keys(SCENARIOS).filter((n) => !SCENARIOS[n].optIn);
for (const n of names) if (!SCENARIOS[n]) usage(2, `unknown scenario "${n}"`);

const load = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);
let AgentSession, defaultToolRegistry, EmbeddedLlamaProvider, OpenAICompatibleProvider;
try {
  ({ AgentSession } = await load("agent.js"));
  ({ defaultToolRegistry } = await load("toolRegistry.js"));
  ({ EmbeddedLlamaProvider } = await load("providers/embeddedLlama.js"));
  ({ OpenAICompatibleProvider } = await load("providers/openaiCompatible.js"));
} catch (err) {
  usage(2, `Could not load the build in ${DIST}. Run \`npm run build\` first. (${err instanceof Error ? err.message : err})`);
}

const embedded = target.startsWith("embedded:");
let provider, model;
if (embedded) {
  model = target.slice("embedded:".length);
  provider = new EmbeddedLlamaProvider({ size: model });
} else if (target.startsWith("server:")) {
  const [baseUrl, name] = target.slice("server:".length).split("|");
  if (!baseUrl || !name) usage(2, 'a server target needs both parts: server:<base url>|<model name>');
  model = name;
  provider = new OpenAICompatibleProvider({ baseUrl, local: true });
} else usage(2, `unknown target "${target}"`);

const health = await provider.healthCheck();
if (!health.ok) usage(2, `The model is not ready: ${health.error}`);

let refused = [];

async function runScenario(name) {
  refused = [];
  const spec = SCENARIOS[name];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `la-eval-${name}-`));
  const { testFileHash } = buildFixture(dir);
  const session = new AgentSession({
    workspaceRoot: dir,
    model,
    provider,
    tools: defaultToolRegistry(undefined, { taskList: !embedded, delegate: !embedded, webSearch: false }),
    permissionMode: spec.mode,
    getHooks: async () => [],
    onApprovalNeeded: async (call) => {
      if (isSafeForEval(call)) return { approved: true };
      refused.push(`${call.name} ${JSON.stringify(call.arguments).slice(0, 120)}`);
      return { approved: false };
    },
  });
  const turns = [];
  const started = Date.now();
  for (const task of spec.turns) {
    const turn = { task, text: "", tools: [], success: null, errors: [], ms: 0 };
    const t0 = Date.now();
    try {
      for await (const ev of session.run(task)) {
        if (ev.type === "tool.start") turn.tools.push({ name: ev.call.name, args: JSON.stringify(ev.call.arguments).slice(0, 300) });
        else if (ev.type === "tool.result") {
          const last = turn.tools[turn.tools.length - 1];
          if (last) last.result = `${ev.result.ok ? "ok" : "failed"}: ${JSON.stringify(ev.result).slice(0, 300)}`;
        }
        else if (ev.type === "text") turn.text += ev.text + "\n";
        else if (ev.type === "error") turn.errors.push(ev.message);
        else if (ev.type === "done") turn.success = ev.success;
        const limit = spec.turnLimitMs ?? TURN_LIMIT_MS;
        if (Date.now() - t0 > limit) {
          turn.errors.push(`stopped: the turn took longer than ${limit / 1000} s`);
          break;
        }
      }
    } catch (err) {
      turn.errors.push(`threw: ${err instanceof Error ? err.message : err}`);
    }
    turn.ms = Date.now() - t0;
    turns.push(turn);
  }
  const failures = spec.check({ dir, testFileHash, turns });
  for (const t of turns) if (t.errors.length) failures.push(...t.errors);
  fs.rmSync(dir, { recursive: true, force: true });
  return { name, refused: [...refused], pass: failures.length === 0, failures, seconds: Math.round((Date.now() - started) / 1000), tools: turns.flatMap((t) => t.tools.map((x) => x.name)),
    calls: turns.flatMap((t) => t.tools), answer: turns[turns.length - 1]?.text.trim().slice(0, 400) ?? "" };
}

const results = [];
for (const name of names) {
  const r = await runScenario(name);
  results.push(r);
  console.log(`${r.pass ? "PASS" : "FAIL"}  ${name.padEnd(13)} ${String(r.seconds).padStart(4)} s  tools: ${r.tools.join(",") || "none"}`);
  for (const f of r.failures) console.log(`        - ${f}`);
  for (const x of r.refused) console.log(`        ! refused: ${x}`);
  if (verbose) {
    for (const c of r.calls) console.log(`        > ${c.name} ${c.args ?? ""}\n          ${c.result ?? ""}`);
    console.log(`        answer: ${r.answer.replace(/\s+/g, " ")}`);
  }
}
const passed = results.filter((r) => r.pass).length;
console.log(`\n${target}: ${passed} of ${results.length} scenarios passed`);
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ target, date: new Date().toISOString(), results }, null, 2));
process.exit(passed === results.length ? 0 : 1);
