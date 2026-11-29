#!/usr/bin/env node
// Runs every check that should pass before a release, in the right order, and
// prints one verdict. It switches the database module between its Node build
// and its Electron build for you, and always switches it back to the Node build
// at the end, even when a check fails or you press Ctrl+C.
//
//   npm run release:checks                         build, tests, interface, accessibility
//   npm run release:checks -- --model qwen-coder-7b   also a real model in the real window
//   npm run release:checks -- --eval embedded:qwen-coder-3b   also the real-model tasks
//   npm run release:checks -- --skip-build         when the app is already built
//   npm run release:checks -- --allow-skip         accept steps that cannot run here
//
// Exit code: 0 ready, 1 a check failed, 2 a step could not run.
// One-time setup for the app checks: npm install --no-save playwright-core axe-core
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { planSteps, exitCodeFor, formatSummary, missingPrerequisites } from "./release-checks-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const options = { skipBuild: args.includes("--skip-build"), model: flag("--model"), evalTarget: flag("--eval"), allowSkip: args.includes("--allow-skip"), verbose: args.includes("--verbose") };

const require = createRequire(path.join(ROOT, "package.json"));
const canRequire = (name) => {
  try {
    require.resolve(name);
    return true;
  } catch {
    return false;
  }
};
const MODEL_FILES = { "qwen-coder-3b": "Qwen2.5-Coder-3B", "qwen-coder-7b": "Qwen2.5-Coder-7B" };
const modelDir = path.join(os.homedir(), ".node-llama-cpp", "models");
const have = {
  playwright: canRequire("playwright-core"),
  axe: canRequire("axe-core"),
  display: process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
  model: !options.model || (Boolean(MODEL_FILES[options.model]) && fs.existsSync(modelDir) && fs.readdirSync(modelDir).some((f) => f.includes(MODEL_FILES[options.model]))),
};

const steps = planSteps(options);
const prerequisiteNotes = missingPrerequisites(steps, have);
const results = [];
let nativeFor = "unknown"; // which build of the database module is in place: unknown until the first step sets it

function run(step) {
  const started = Date.now();
  const proc = spawnSync(step.cmd, step.args, { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32", maxBuffer: 64 * 1024 * 1024 });
  const seconds = Math.round((Date.now() - started) / 1000);
  const output = `${proc.stdout ?? ""}${proc.stderr ?? ""}`;
  return { ok: proc.status === 0, seconds, output, status: proc.status };
}

function restoreNodeBuild() {
  if (nativeFor === "node") return;
  console.log("\nSwitching the database module back to its Node build...");
  const back = spawnSync("npm", ["rebuild", "better-sqlite3"], { cwd: ROOT, encoding: "utf8", shell: process.platform === "win32" });
  if (back.status === 0) nativeFor = "node";
  else console.error("Could not switch it back. Run `npm rebuild better-sqlite3` yourself, or `npm test` will fail.");
}
process.on("SIGINT", () => {
  restoreNodeBuild();
  process.exit(130);
});

try {
  for (const step of steps) {
    const note = prerequisiteNotes.get(step.id);
    if (note) {
      results.push({ id: step.id, name: step.name, status: "skip", note });
      console.log(`SKIP  ${step.name} - ${note}`);
      continue;
    }
    // Put the right build of the database module in place for this step.
    if (step.needs === "node-native" && nativeFor !== "node") {
      restoreNodeBuild();
    }
    console.log(`\n== ${step.name}`);
    const r = run(step);
    if (step.id === "node-native" && r.ok) nativeFor = "node";
    if (step.id === "electron-native") nativeFor = "electron"; // even a failed build may leave a half-built module: switch it back at the end either way
    if (options.verbose || !r.ok) console.log(r.output.split("\n").slice(-40).join("\n"));
    else console.log(r.output.split("\n").filter((l) => /passed|met|PASS|FAIL|Findings|Every fixed/.test(l)).slice(-6).join("\n"));
    if (step.setup) {
      // A setup step is not a check: report it only when it fails.
      if (!r.ok) results.push({ id: step.id, name: step.name, status: "fail", seconds: r.seconds, note: "see the output above" });
      continue;
    }
    results.push({ id: step.id, name: step.name, status: r.ok ? "pass" : r.status === 2 ? "skip" : "fail", seconds: r.seconds, note: r.ok ? "" : r.status === 2 ? "the check could not run (see the output above)" : "see the output above" });
  }
} finally {
  restoreNodeBuild();
}

console.log(`\n${"=".repeat(60)}\n${formatSummary(results, options)}`);
process.exit(exitCodeFor(results, options));
