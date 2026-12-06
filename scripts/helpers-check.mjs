#!/usr/bin/env node
// Starts the real desktop app against a fake model and checks a helper that may change files end to end:
// the model starts a helper with delegate_work, the person approves the start, the helper asks to edit a
// file, and THAT approval card appears in the same window, is answered there, and the file is written
// only after approval. A second task rejects the helper's edit and checks no file is made. The fake model
// tells the main agent and the helper apart by their instructions. It needs a display and the built app,
// so it is not part of `npm test`.
//
//   npm run build
//   npm install --no-save playwright-core         (once; not a project dependency)
//   npm run rebuild:native                        (the app needs its own database build)
//   npm run check:helpers
//
// It uses a temporary data folder (--user-data-dir only) and a temporary workspace.
// Exit code: 0 all passed, 1 a check failed, 2 it could not run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(ROOT, "package.json"));
let playwright;
try {
  playwright = req("playwright-core");
} catch {
  console.error("playwright-core is not installed. Run `npm install --no-save playwright-core` and try again.");
  process.exit(2);
}
const electronPath = req("electron");

let helperRequests = 0;
const server = http.createServer((rq, rs) => {
  if (rq.url?.endsWith("/models")) {
    rs.writeHead(200, { "content-type": "application/json" });
    rs.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
    return;
  }
  let body = "";
  rq.on("data", (d) => (body += d));
  rq.on("end", () => {
    const messages = JSON.parse(body || "{}").messages ?? [];
    const system = String(messages.find((m) => m.role === "system")?.content ?? "");
    const isHelper = system.includes("You are a helper for a coding agent");
    const lastUser = messages.map((m) => m.role).lastIndexOf("user");
    const userText = typeof messages[lastUser]?.content === "string" ? messages[lastUser].content : "";
    const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
    rs.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o) => rs.write(`data: ${JSON.stringify(o)}\n\n`);
    const toolCall = (id, name, args) => {
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    };
    const say = (text) => {
      send({ choices: [{ delta: { content: text } }] });
      send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    };
    if (isHelper) {
      helperRequests++;
      const file = /Create (\S+)/.exec(userText)?.[1] ?? "helper-made.txt";
      if (!answered) toolCall("hcall1", "edit_file", { path: file, content: "made by helper\n" });
      else say("Helper finished.");
    } else {
      const file = /FILE=(\S+)/.exec(userText)?.[1] ?? "helper-made.txt";
      if (userText.includes("DELEGATE_WORK") && !answered) toolCall("mcall1", "delegate_work", { task: `Create ${file} with one line of text.` });
      else say("Main done.");
    }
    rs.write("data: [DONE]\n\n");
    rs.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "la-helpers-ws-"));
const ud = fs.mkdtempSync(path.join(os.tmpdir(), "la-helpers-ud-"));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const results = [];
const rec = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const exists = (f) => fs.existsSync(path.join(ws, f));
const log = (page) => page.locator("#event-log").innerText();

let code = 1;
let app;
try {
  app = await playwright._electron.launch({ executablePath: electronPath, args: [path.join(ROOT, "dist/electron/main.js"), `--user-data-dir=${ud}`], cwd: ROOT, env });
  await app.evaluate(({ dialog }, f) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] }); }, ws);
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 820 }).catch(() => {});
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1500);
  for (const s of ["#onboarding-dismiss", "#whats-new-dismiss"]) if (await page.locator(s).isVisible().catch(() => false)) await page.click(s);
  await page.click("#choose-workspace");
  await page.waitForTimeout(300);
  await page.selectOption("#model-select", "custom-server");
  await page.fill("#base-url", `http://127.0.0.1:${port}/v1`);
  await page.fill("#external-model", "fake-model");
  await page.click("#start-session");
  await page.waitForSelector("#task-input:not([disabled])", { timeout: 45000 });
  const send = async (text) => {
    await page.locator("#task-input").fill(text);
    await page.locator("#task-input").press("Enter");
  };
  const approveButtons = () => page.locator(".approve-btn:not([disabled])");
  const denyButtons = () => page.locator(".deny-btn:not([disabled])");

  // Task 1: approve the start, then approve the helper's edit.
  await send("DELEGATE_WORK FILE=helper-made.txt");
  await approveButtons().first().waitFor({ timeout: 45000 });
  rec("starting the helper asks first", /delegate_work|Handing off|Handed off/i.test(await log(page)));
  await approveButtons().first().click();
  await page.waitForFunction(() => document.querySelectorAll(".approve-btn:not([disabled])").length > 0 && document.body.innerText.includes("helper-made.txt"), null, { timeout: 45000 }).catch(() => {});
  await approveButtons().first().waitFor({ timeout: 45000 });
  const card = await log(page);
  rec("the helper's edit shows an approval card in the same window", /helper-made\.txt/.test(card) && /Edit/i.test(card));
  rec("the helper's file is not written before approval", !exists("helper-made.txt"));
  await approveButtons().first().click();
  await page.waitForFunction(() => document.body.innerText.includes("Main done."), null, { timeout: 45000 }).catch(async (e) => {
    console.error("window text when the reply did not arrive:\n" + (await log(page)).slice(0, 1200));
    throw e;
  });
  rec("the file is written after approval", exists("helper-made.txt") && fs.readFileSync(path.join(ws, "helper-made.txt"), "utf8") === "made by helper\n");
  rec("the helper ran as a separate model session", helperRequests >= 2, `${helperRequests} helper request(s)`);
  rec("the main agent carried on after the helper", (await log(page)).includes("Main done."));

  // Task 2: approve the start, reject the helper's edit.
  await send("DELEGATE_WORK FILE=rejected.txt");
  await approveButtons().first().waitFor({ timeout: 45000 });
  await approveButtons().first().click();
  await page.waitForFunction(() => document.body.innerText.includes("rejected.txt") && document.querySelectorAll(".deny-btn:not([disabled])").length > 0, null, { timeout: 45000 });
  await denyButtons().first().click();
  await page.waitForFunction(() => (document.body.innerText.match(/Main done\./g) ?? []).length >= 2, null, { timeout: 45000 }).catch(() => {});
  rec("a rejected helper edit writes no file", !exists("rejected.txt"));
  code = results.every(Boolean) ? 0 : 1;
} catch (e) {
  console.error("ERROR", e);
  code = 2;
} finally {
  await app?.close().catch(() => {});
  server.close();
  for (const d of [ws, ud]) fs.rmSync(d, { recursive: true, force: true });
}
console.log(code === 0 ? "ALL PASS" : "FAILED");
process.exit(code);
