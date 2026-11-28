#!/usr/bin/env node
// Runs a real local model inside the real desktop app on a small project and
// measures what a person would feel: how fast the screen reacts, how long the
// first answer takes, and whether the screen stays smooth while the model works.
// It needs a display, the built app and a model that is already downloaded, so
// it is not part of `npm test`. Run it after a change to the renderer, the
// agent loop or the default model.
//
//   npm run build
//   npm install --no-save playwright-core        (once)
//   npm run rebuild:native                       (the app needs its own database build)
//   npm run check:window -- --model qwen-coder-7b
//   npm rebuild better-sqlite3                   (back to the Node build, or `npm test` fails)
//
// Models: qwen-coder-3b (8 GB machines) or qwen-coder-7b (16 GB machines).
// It uses a temporary data folder and a temporary copy of the project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildFixture } from "./real-model-eval-scenarios.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const MODEL = flag("--model") ?? "qwen-coder-7b";
const outDir = flag("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "la-window-shots-"));
fs.mkdirSync(outDir, { recursive: true });

const MODEL_FILES = { "qwen-coder-3b": "Qwen2.5-Coder-3B", "qwen-coder-7b": "Qwen2.5-Coder-7B" };
if (!MODEL_FILES[MODEL]) {
  console.error(`Unknown model "${MODEL}". Use one of: ${Object.keys(MODEL_FILES).join(", ")}.`);
  process.exit(2);
}
const modelDir = path.join(os.homedir(), ".node-llama-cpp", "models");
if (!fs.existsSync(modelDir) || !fs.readdirSync(modelDir).some((f) => f.includes(MODEL_FILES[MODEL]))) {
  console.error(`The model ${MODEL} is not downloaded yet (looked in ${modelDir}). Start it once in the app, then run this check again.`);
  process.exit(2);
}
let playwright;
for (const base of [ROOT]) {
  try {
    playwright = createRequire(path.join(base, "package.json"))("playwright-core");
  } catch {
    /* next */
  }
}
if (!playwright) {
  console.error("playwright-core is not installed. Run `npm install --no-save playwright-core` and try again.");
  process.exit(2);
}
const electronBinary = { darwin: "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", win32: "node_modules/electron/dist/electron.exe", linux: "node_modules/electron/dist/electron" }[process.platform];
if (!fs.existsSync(path.join(ROOT, "dist/electron/main.js")) || !fs.existsSync(path.join(ROOT, electronBinary))) {
  console.error("The app is not built or Electron is not installed. Run `npm run build` first.");
  process.exit(2);
}

// The limits. A normal run on a 7B or 3B model is well inside every one of them.
const BUDGETS = {
  "instructions card shows plain words, not JSON (1 = yes)": { value: (m) => (m.card?.plain ? 1 : 0), min: 1 },
  "screen reacts after the instructions are approved (ms)": { value: (m) => m.feedbackAfterApproveMs, max: 500 },
  "first answer text appears (s)": { value: (m) => (m.firstTextMs === null ? 999 : m.firstTextMs / 1000), max: 90 },
  "p95 frame time while the model works (ms)": { value: (m) => m.p95, max: 20 },
  "frames over 100 ms while the model works": { value: (m) => m.over100, max: 2 },
  "long tasks while the model works": { value: (m) => m.longTasks, max: 2 },
  "a reply with the model's whole answer shown (1 = yes)": { value: (m) => (m.answerLength > 40 ? 1 : 0), min: 1 },
};

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "la-window-ws-"));
buildFixture(workspace);
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "la-window-data-"));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const app = await playwright._electron.launch({ executablePath: path.join(ROOT, electronBinary), args: [path.join(ROOT, "dist/electron/main.js"), `--user-data-dir=${userData}`], cwd: ROOT, env });
let exitCode = 1;
try {
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, workspace);
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1500);
  const shot = (n) => page.screenshot({ path: path.join(outDir, `${n}.png`) });
  if (await page.locator("#onboarding-dismiss").isVisible().catch(() => false)) await page.click("#onboarding-dismiss");
  if (await page.locator("#whats-new-dismiss").isVisible().catch(() => false)) await page.click("#whats-new-dismiss");
  await page.click("#choose-workspace");
  await page.waitForTimeout(300);
  await page.selectOption("#model-select", MODEL);
  await page.click("#start-session");
  await page.waitForSelector("#task-input:not([disabled])", { timeout: 240000 });
  await page.evaluate(() => {
    const m = (window.__m = { frames: [], long: [], marks: {}, t0: 0 });
    let last = performance.now();
    const tick = (n) => { m.frames.push(n - last); last = n; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    try { new PerformanceObserver((l) => l.getEntries().forEach((e) => m.long.push(e.duration))).observe({ type: "longtask", buffered: true }); } catch {}
    const log = document.querySelector("#event-log");
    new MutationObserver(() => {
      const mark = (k) => { if (!(k in m.marks)) m.marks[k] = performance.now(); };
      if (log.querySelector(".log-thinking")) mark("thinking");
      if (log.querySelector(".log-text")) mark("firstText");
    }).observe(log, { childList: true, subtree: true, characterData: true });
  });
  await page.fill("#task-input", "How does payment retry work in this project? How many attempts and what delay?");
  await page.press("#task-input", "Enter");
  await page.waitForSelector(".approve-btn:not([disabled])", { timeout: 30000 });
  await page.waitForTimeout(300);
  await shot("01-instructions-card");
  const card = await page.evaluate(() => {
    const title = document.querySelector(".tool-card-title")?.textContent ?? "";
    const shown = document.querySelector(".tool-card-full")?.textContent ?? "";
    return { title, plain: !title.includes("{") && !shown.includes('"overridesBuiltin"') && !!document.querySelector(".tool-card-intro") && !!document.querySelector(".permission-prompt")?.dataset.question };
  });
  await page.evaluate(() => { const m = window.__m; m.marks = {}; m.frames = []; m.long = []; m.t0 = performance.now(); });
  await page.click(".approve-btn:not([disabled])");
  await page.waitForTimeout(1500);
  await shot("02-after-approve");
  await page.waitForFunction(() => document.querySelector("#stop-task")?.hidden === true && !document.querySelector("#run-task")?.disabled, null, { timeout: 420000 });
  await page.waitForTimeout(500);
  await shot("03-done");
  const r = await page.evaluate(() => {
    const m = window.__m;
    const f = [...m.frames].sort((a, b) => a - b);
    const q = (p) => f[Math.min(f.length - 1, Math.floor(f.length * p))] ?? 0;
    const rel = (k) => (k in m.marks ? Math.round(m.marks[k] - m.t0) : null);
    const texts = [...document.querySelectorAll("#event-log .log-text")];
    return { feedbackAfterApproveMs: rel("thinking"), firstTextMs: rel("firstText"), p95: +q(0.95).toFixed(1), max: +(f[f.length - 1] ?? 0).toFixed(0), over100: f.filter((x) => x > 100).length, longTasks: m.long.length, answerLength: (texts[texts.length - 1]?.textContent ?? "").length, tools: [...document.querySelectorAll(".tool-card-title")].map((e) => e.textContent), warnings: [...document.querySelectorAll(".log-warning")].map((e) => e.textContent) };
  });
  const m = { ...r, card };
  console.log(`Model: ${MODEL}. Tools used: ${m.tools.join(" | ")}`);
  if (m.warnings.length) console.log(`Warning shown under the answer: ${m.warnings[0]}`);
  let failed = 0;
  for (const [name, b] of Object.entries(BUDGETS)) {
    const v = b.value(m);
    const ok = v !== null && (b.max === undefined || v <= b.max) && (b.min === undefined || v >= b.min);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${v}  (${b.max !== undefined ? `max ${b.max}` : `min ${b.min}`})`);
  }
  console.log(`\n${Object.keys(BUDGETS).length - failed} of ${Object.keys(BUDGETS).length} limits met. Screenshots: ${outDir}`);
  exitCode = failed === 0 ? 0 : 1;
} catch (err) {
  console.error(`The check could not finish: ${err instanceof Error ? err.message : err}`);
  exitCode = 2;
} finally {
  await app.close().catch(() => {});
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
}
process.exit(exitCode);
