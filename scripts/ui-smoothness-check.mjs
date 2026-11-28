#!/usr/bin/env node
// Launches the real desktop app against a fake streaming model server, plays
// one long answer, and measures how smooth it feels. It fails (exit code 1)
// when a budget is missed. It needs a display and the built app, so it is not
// part of `npm test`. Run it after a change to the renderer, the styles or
// the streaming code.
//
//   npm run build
//   npm install --no-save playwright-core     (once; not a project dependency)
//   npm run check:ui
//   npm run check:ui -- --out /tmp/ui-shots   (keeps the screenshots)
//
// It uses a temporary user data folder (--user-data-dir only) and a fake model
// on a free local port. Nothing in your own app data is read or changed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const repo = path.resolve(flag("--repo") ?? ROOT);
const outDir = flag("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "la-ui-shots-"));
fs.mkdirSync(outDir, { recursive: true });

// playwright-core is looked up next to the app under test first, then next to this script.
let playwright;
for (const base of [repo, ROOT]) {
  try {
    playwright = createRequire(path.join(base, "package.json"))("playwright-core");
    break;
  } catch {
    /* try the next place */
  }
}
if (!playwright) {
  console.error("playwright-core is not installed. Run `npm install --no-save playwright-core` and try again.");
  process.exit(2);
}
const electronBinary = {
  darwin: "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
  win32: "node_modules/electron/dist/electron.exe",
  linux: "node_modules/electron/dist/electron",
}[process.platform];
const mainFile = path.join(repo, "dist/electron/main.js");
if (!fs.existsSync(mainFile) || !fs.existsSync(path.join(repo, electronBinary))) {
  console.error("The app is not built or Electron is not installed. Run `npm run build` first (and `node node_modules/electron/install.js` if Electron is missing).");
  process.exit(2);
}

// The measured limits. A normal run is well inside every one of them.
const BUDGETS = {
  "p95 frame time (ms)": { value: (m) => m.p95, max: 20 },
  "frames over 50 ms": { value: (m) => m.over50ms, max: 3 },
  "long tasks (over 50 ms of script)": { value: (m) => m.longTasks, max: 2 },
  "layout shift": { value: (m) => m.layoutShift, max: 0.05 },
  "gap from the end after a reply (px)": { value: (m) => m.logScrollGap, max: 40 },
  "view moved during a reply while the reader was scrolled up (px)": { value: (m) => m.reader.heldTop, max: 40 },
  "view moved at the end of a reply while the reader was scrolled up (px)": { value: (m) => m.reader.topAfterDone, max: 40 },
  "gap from the end after sending a message (px)": { value: (m) => m.reader.gapAfterSend, max: 40 },
  "example chips shown for a new session (1 = yes)": { value: (m) => (m.chipsVisible ? 1 : 0), min: 1 },
  "greeting shown in a new empty chat (1 = yes)": { value: (m) => (m.welcomeShown ? 1 : 0), min: 1 },
  "greeting gone after the first message (1 = yes)": { value: (m) => (m.welcomeGoneAfterSend ? 1 : 0), min: 1 },
  "tool card reads in plain words (1 = yes)": { value: (m) => (/^Listed /.test(m.toolTitle ?? "") ? 1 : 0), min: 1 },
  "permission lines for allowed calls": { value: (m) => m.permissionLines, max: 0 },
  "approval card shows the end of a long command (1 = yes)": { value: (m) => (m.approvalShowsTail ? 1 : 0), min: 1 },
  "approval card shows hidden characters as codes and warns (1 = yes)": { value: (m) => (m.approvalShowsHiddenAsCodes ? 1 : 0), min: 1 },
};
const TAIL_MARKER = "THE_HIDDEN_TAIL_MARKER";

const ANSWER = [
  "# Payment retry in shopkit\n\nThe retry policy lives in **src/payments/retry.js**. Here is how it works:\n\n",
  "1. A payment call fails with an error code.\n2. `shouldRetry(errorCode, attempt)` decides whether to try again.\n3. `delayFor(attempt)` returns how long to wait first.\n\n",
  "## The numbers\n\n| Setting | Value | Note |\n|---|---|---|\n| MAX_ATTEMPTS | 4 | total tries |\n| BASE_DELAY_MS | 250 | doubles each time |\n\n",
  "## The code\n\n```js\nconst MAX_ATTEMPTS = 4;\nconst BASE_DELAY_MS = 250;\n\nfunction shouldRetry(errorCode, attempt) {\n  if (NEVER_RETRY.has(errorCode)) return false;\n  return attempt < MAX_ATTEMPTS;\n}\n```\n\n",
  "## Why\n\n- A **declined card** will not succeed on a second try.\n- The delay *doubles*.\n\n> Tip: if you raise `MAX_ATTEMPTS`, also check the checkout timeout.\n\n---\n\n",
  "The delays are 250 ms, 500 ms and 1000 ms between the four attempts. ".repeat(40),
  "\n\nLet me know if you want me to change the policy.\n",
].join("");

function startFakeModel() {
  const server = http.createServer((req, res) => {
    if (req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fake-model", object: "model" }] }));
      return;
    }
    if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        let i = 0;
        const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        // The first request of the conversation asks to list the folder; every later one answers.
        const messages = JSON.parse(body || "{}").messages ?? [];
        const hasToolResult = messages.some((m) => m.role === "tool");
        const lastUser = messages.map((m) => m.role).lastIndexOf("user");
        const askedForLongCommand = typeof messages[lastUser]?.content === "string" && messages[lastUser].content.includes("LONGCMD");
        const toolResultAfterLastUser = messages.slice(lastUser + 1).some((m) => m.role === "tool");
        if (askedForLongCommand && !toolResultAfterLastUser) {
          // A command that needs approval, with its end far beyond a short title.
          const command = "echo hello \u202Etxt.sh " + "a".repeat(200) + " ; echo THE_HIDDEN_TAIL_MARKER"; // with a right-to-left override inside
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call2", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command }) } }] } }] });
          send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        if (!hasToolResult) {
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "list_directory", arguments: '{"path":"."}' } }] } }] });
          send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        const timer = setInterval(() => {
          if (i >= ANSWER.length) {
            clearInterval(timer);
            send({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 900 } });
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          send({ choices: [{ delta: { content: ANSWER.slice(i, i + 4) } }] });
          i += 4;
        }, 12);
        res.on("close", () => clearInterval(timer)); // the response, not the request: the request closes as soon as its body is read
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const server = await startFakeModel();
const port = server.address().port;
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "la-ui-data-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "la-ui-workspace-"));
fs.writeFileSync(path.join(workspace, "package.json"), "{}\n");
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const app = await playwright._electron.launch({ executablePath: path.join(repo, electronBinary), args: [mainFile, `--user-data-dir=${userData}`], cwd: repo, env });
let exitCode = 1;
try {
  // The folder picker is a native dialog: answer it with the temporary workspace.
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, workspace);
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 820 }).catch(() => {});
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1500);
  const shot = (name) => page.screenshot({ path: path.join(outDir, `${name}.png`) });
  await shot("01-first-launch");
  if (await page.locator("#onboarding-dismiss").isVisible().catch(() => false)) await page.click("#onboarding-dismiss");
  if (await page.locator("#whats-new-dismiss").isVisible().catch(() => false)) await page.click("#whats-new-dismiss");
  await page.click("#choose-workspace");
  await page.waitForTimeout(300);
  await page.selectOption("#model-select", "custom-server");
  await page.fill("#base-url", `http://127.0.0.1:${port}/v1`);
  await page.fill("#external-model", "fake-model");
  await page.click("#start-session");
  await page.waitForSelector("#task-input:not([disabled])", { timeout: 20000 });
  await shot("02-ready");
  const chipsVisible = await page.locator("#example-prompts").isVisible();
  const welcomeShown = await page.locator("#welcome").isVisible();

  await page.evaluate(() => {
    window.__m = { frames: [], long: [], shift: 0 };
    let last = performance.now();
    const tick = (now) => { window.__m.frames.push(now - last); last = now; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    try { new PerformanceObserver((l) => l.getEntries().forEach((e) => window.__m.long.push(e.duration))).observe({ type: "longtask", buffered: true }); } catch {}
    try { new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (!e.hadRecentInput) window.__m.shift += e.value; })).observe({ type: "layout-shift", buffered: true }); } catch {}
  });
  const finished = () => page.waitForFunction(() => document.querySelector("#stop-task")?.hidden === true && !document.querySelector("#run-task")?.disabled, null, { timeout: 120000 });
  const scrollTop = () => page.evaluate(() => Math.round(document.querySelector("#log-section").scrollTop));
  const gap = () => page.evaluate(() => { const s = document.querySelector("#log-section"); return Math.round(s.scrollHeight - s.scrollTop - s.clientHeight); });

  await page.fill("#task-input", "How does payment retry work in this project?");
  await page.evaluate(() => { window.__m.frames.length = 0; });
  await page.press("#task-input", "Enter");
  await page.waitForTimeout(2500);
  const welcomeGoneAfterSend = !(await page.locator("#welcome").isVisible());
  await shot("03-streaming");
  await finished();
  await page.waitForTimeout(600);
  await shot("04-done");
  const logScrollGap = await gap();
  const metrics = await page.evaluate(() => {
    const f = [...window.__m.frames].sort((a, b) => a - b);
    const q = (p) => f[Math.min(f.length - 1, Math.floor(f.length * p))] ?? 0;
    return { frames: f.length, p95: +q(0.95).toFixed(1), max: +(f[f.length - 1] ?? 0).toFixed(1), over50ms: f.filter((x) => x > 50).length, longTasks: window.__m.long.length, layoutShift: +window.__m.shift.toFixed(4) };
  });

  // A reader who scrolls up during a reply must stay where they are; a new message returns to the end.
  await page.fill("#task-input", "Explain it once more, please.");
  await page.press("#task-input", "Enter");
  await page.waitForTimeout(3000);
  await page.evaluate(() => { document.querySelector("#log-section").scrollTop = 0; });
  await page.waitForTimeout(1500);
  const heldTop = await scrollTop();
  await finished();
  await page.waitForTimeout(500);
  const topAfterDone = await scrollTop();
  await page.fill("#task-input", "And a third time.");
  await page.press("#task-input", "Enter");
  await page.waitForTimeout(1500);
  const gapAfterSend = await gap();
  await finished();

  const toolTitle = await page.locator(".tool-card-title").first().textContent().catch(() => null);
  const permissionLines = await page.evaluate(() => [...document.querySelectorAll(".log-status")].filter((e) => e.textContent?.includes("[permission]")).length);
  // A command that needs approval: the card must show all of it, not just a short title.
  await page.fill("#task-input", "Run it please. LONGCMD");
  await page.press("#task-input", "Enter");
  await page.waitForSelector(".approve-btn:not([disabled])", { timeout: 20000 });
  const approvalText = (await page.locator(".tool-card-full").last().textContent({ timeout: 2000 }).catch(() => "")) ?? "";
  const approvalShowsTail = approvalText.includes(TAIL_MARKER);
  const warned = (await page.locator(".tool-card-warning").count()) > 0;
  const approvalShowsHiddenAsCodes = approvalText.includes("\\u202E") && !approvalText.includes("\u202E") && warned;
  await shot("05-approval");
  await page.click(".deny-btn:not([disabled])");
  await finished();

  const m = { ...metrics, logScrollGap, approvalShowsTail, approvalShowsHiddenAsCodes, chipsVisible, welcomeShown, welcomeGoneAfterSend, toolTitle, permissionLines, reader: { heldTop, topAfterDone, gapAfterSend } };
  let failed = 0;
  for (const [name, b] of Object.entries(BUDGETS)) {
    const v = b.value(m);
    const ok = (b.max === undefined || v <= b.max) && (b.min === undefined || v >= b.min);
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${v}  (${b.max !== undefined ? `max ${b.max}` : `min ${b.min}`})`);
  }
  console.log(`\n${Object.keys(BUDGETS).length - failed} of ${Object.keys(BUDGETS).length} budgets met. Screenshots: ${outDir}`);
  exitCode = failed === 0 ? 0 : 1;
} catch (err) {
  console.error(`The check could not finish: ${err instanceof Error ? err.message : err}`);
  exitCode = 2;
} finally {
  await app.close().catch(() => {});
  server.close();
  fs.rmSync(userData, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
}
process.exit(exitCode);
