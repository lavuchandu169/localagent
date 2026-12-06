#!/usr/bin/env node
// Starts the real desktop app against a fake model and checks saved memory end to end: the model asks
// to remember a note, the person sees an approval card with the exact text, the note is saved, a NEW
// app start sends the note in the system prompt, and /memory and /forget work. The fake model records
// every request, so the check looks at what the model really received. It needs a display and the built
// app, so it is not part of `npm test`.
//
//   npm run build
//   npm install --no-save playwright-core         (once; not a project dependency)
//   npm run rebuild:native                        (the app needs its own database build)
//   npm run check:memory
//
// It uses a temporary data folder (--user-data-dir only), a temporary workspace, and a temporary memory
// folder (LOCALAGENT_MEMORY_DIR). Your own saved notes are never read or changed.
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
const FACT = "prefers tabs over spaces";

const requests = [];
const server = http.createServer((rq, rs) => {
  if (rq.url?.endsWith("/models")) {
    rs.writeHead(200, { "content-type": "application/json" });
    rs.end(JSON.stringify({ data: [{ id: "fake-model" }] }));
    return;
  }
  let body = "";
  rq.on("data", (d) => (body += d));
  rq.on("end", () => {
    requests.push(body);
    const messages = JSON.parse(body || "{}").messages ?? [];
    const lastUser = messages.map((m) => m.role).lastIndexOf("user");
    const asked = typeof messages[lastUser]?.content === "string" && messages[lastUser].content.includes("REMEMBER_TOOL");
    const answered = messages.slice(lastUser + 1).some((m) => m.role === "tool");
    rs.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o) => rs.write(`data: ${JSON.stringify(o)}\n\n`);
    if (asked && !answered) {
      send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call1", type: "function", function: { name: "remember", arguments: JSON.stringify({ fact: FACT, scope: "project" }) } }] } }] });
      send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    } else {
      send({ choices: [{ delta: { content: "Got it." } }] });
      send({ choices: [{ delta: {}, finish_reason: "stop" }] });
    }
    rs.write("data: [DONE]\n\n");
    rs.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "la-memory-ws-"));
const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-memory-dir-"));
const userDatas = [];
const env = { ...process.env, LOCALAGENT_MEMORY_DIR: memoryDir };
delete env.ELECTRON_RUN_AS_NODE;
const results = [];
const rec = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};
const memoryFiles = () => {
  const out = [];
  const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : out.push(p); } };
  walk(memoryDir);
  return out;
};
const memoryText = () => memoryFiles().map((f) => fs.readFileSync(f, "utf8")).join("\n");

async function launch() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), "la-memory-ud-"));
  userDatas.push(ud);
  const app = await playwright._electron.launch({ executablePath: electronPath, args: [path.join(ROOT, "dist/electron/main.js"), `--user-data-dir=${ud}`], cwd: ROOT, env });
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
  return { app, page };
}
async function send(page, text) {
  await page.locator("#task-input").fill(text);
  await page.locator("#task-input").press("Enter");
}

let code = 1;
try {
  // First app start: the model asks to remember a note.
  let { app, page } = await launch();
  await send(page, "REMEMBER_TOOL please remember that I prefer tabs");
  await page.waitForSelector(".approve-btn:not([disabled])", { timeout: 45000 });
  const card = await page.locator("#event-log").innerText();
  rec("an approval card appears with the exact note", /Remember/i.test(card) && card.includes(FACT), (card.match(/Remember[^\n]*/i) || [""])[0]);
  rec("nothing is saved before the person approves", memoryText() === "");
  await page.click(".approve-btn:not([disabled])");
  await page.waitForFunction(() => document.body.innerText.includes("Got it."), null, { timeout: 45000 });
  rec("the note is saved after approval", memoryText().includes(`- ${FACT}`), memoryFiles().map((f) => path.relative(memoryDir, f)).join(","));
  rec("the note is saved outside the workspace", fs.readdirSync(ws).length === 0);
  await send(page, "/memory");
  await page.waitForFunction((fact) => document.body.innerText.includes(fact) && document.body.innerText.includes("Saved memory"), FACT, { timeout: 10000 }).catch(() => {});
  rec("/memory lists the note", (await page.locator("#event-log").innerText()).includes("Saved memory"));
  await app.close().catch(() => {});

  // Second app start: a new session must know the note.
  ({ app, page } = await launch());
  const before = requests.length;
  await send(page, "hello");
  await page.waitForFunction(() => document.body.innerText.includes("Got it."), null, { timeout: 45000 }).catch(async (e) => {
    console.error("window text when the reply did not arrive:\n" + (await page.locator("#event-log").innerText()).slice(0, 800));
    throw e;
  });
  const sent = JSON.parse(requests[before]);
  const system = sent.messages.find((m) => m.role === "system")?.content ?? "";
  rec("a new session sends the saved note in its system prompt", String(system).includes(FACT) && String(system).includes("Saved memory"));
  rec("the note says it never overrides the rules", /never override/i.test(String(system)));
  await send(page, "/forget 1");
  await page.waitForFunction(() => document.body.innerText.includes("Removed:"), null, { timeout: 10000 }).catch(() => {});
  rec("/forget removes the note from the file", !memoryText().includes(`- ${FACT}`));
  await app.close().catch(() => {});
  code = results.every(Boolean) ? 0 : 1;
} catch (e) {
  console.error("ERROR", e);
  code = 2;
} finally {
  server.close();
  for (const d of [ws, memoryDir, ...userDatas]) fs.rmSync(d, { recursive: true, force: true });
}
console.log(code === 0 ? "ALL PASS" : "FAILED");
process.exit(code);
