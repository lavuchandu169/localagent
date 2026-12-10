#!/usr/bin/env node
// Starts the real desktop app against a fake model and checks "@" file mentions end to end:
// the list opens and filters, the keys work, the chosen file's text reaches the model, and a
// protected file (.env) never does. The fake model records every request, so the check looks at
// what the model really received. It needs a display and the built app, so it is not part of
// `npm test`. Run it after a change to the task box, the picker, or the mention code.
//
//   npm run build
//   npm install --no-save playwright-core axe-core     (once; not project dependencies)
//   npm run rebuild:native                              (the app needs its own database build)
//   npm run check:mentions
//   npm run check:mentions -- --out /tmp/mention-shots   (keeps the screenshots)
//
// It uses a temporary data folder (--user-data-dir only) and a temporary workspace.
// Exit code: 0 all passed, 1 a check failed, 2 it could not run.
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(ROOT, "package.json"));
const playwright = req("playwright-core"); const electronPath = req("electron");
const args = process.argv.slice(2);
const outDir = args.includes("--out") ? args[args.indexOf("--out") + 1] : fs.mkdtempSync(path.join(os.tmpdir(), "la-mention-shots-"));
fs.mkdirSync(outDir, { recursive: true });
const received = [];
const server = http.createServer((rq, rs) => {
  if (rq.url?.endsWith("/models")) { rs.writeHead(200, {"content-type":"application/json"}); rs.end(JSON.stringify({data:[{id:"fake-model"}]})); return; }
  let body = ""; rq.on("data", d => body += d); rq.on("end", () => {
    received.push(body);
    rs.writeHead(200, {"content-type":"text/event-stream"});
    rs.write(`data: ${JSON.stringify({choices:[{delta:{content:"Got it."}}]})}\n\n`);
    rs.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"stop"}]})}\n\ndata: [DONE]\n\n`); rs.end();
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r)); const port = server.address().port;
const ws = fs.mkdtempSync(path.join(os.tmpdir(), "la-mention-ws-")); const ud = fs.mkdtempSync(path.join(os.tmpdir(), "la-mention-ud-"));
fs.mkdirSync(path.join(ws, "src/tools"), {recursive:true});
fs.writeFileSync(path.join(ws, "src/agent.ts"), "export const MARKER_AGENT_TEXT = 42;\n");
fs.writeFileSync(path.join(ws, "src/tools/readFile.ts"), "export const x = 1;\n");
fs.writeFileSync(path.join(ws, "README.md"), "# readme\n");
fs.writeFileSync(path.join(ws, ".env"), "API_SECRET=SUPER_SECRET_VALUE\n");
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const app = await playwright._electron.launch({ executablePath: electronPath, args: [path.join(ROOT,"dist/electron/main.js"), `--user-data-dir=${ud}`], cwd: ROOT, env });
const results = []; const rec = (n, ok, d="") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${n}${d ? "  — " + d : ""}`); };
let code = 1;
try {
  await app.evaluate(({dialog}, f) => { dialog.showOpenDialog = async () => ({canceled:false, filePaths:[f]}); }, ws);
  const page = await app.firstWindow(); await page.setViewportSize({width:1280,height:820}).catch(()=>{});
  await page.waitForLoadState("domcontentloaded"); await page.waitForTimeout(1500);
  for (const s of ["#onboarding-dismiss","#whats-new-dismiss"]) if (await page.locator(s).isVisible().catch(()=>false)) await page.click(s);
  await page.click("#choose-workspace"); await page.waitForTimeout(300);
  await page.selectOption("#model-select", "custom-server");
  await page.fill("#base-url", `http://127.0.0.1:${port}/v1`); await page.fill("#external-model", "fake-model");
  await page.click("#start-session"); await page.waitForSelector("#task-input:not([disabled])", {timeout:20000});
  const input = page.locator("#task-input"); const list = page.locator("#mention-list");
  await input.click(); await input.pressSequentially("explain @ag");
  await page.waitForSelector("#mention-list:not([hidden])", {timeout:5000});
  const opts = await page.locator(".mention-option").allTextContents();
  rec("typing @ag opens the list", opts.length > 0, JSON.stringify(opts));
  rec("src/agent.ts is the first suggestion", opts[0]?.includes("agent.ts"));
  rec(".env is never offered", !(await page.locator("#mention-list").innerText()).includes(".env"));
  await page.screenshot({ path: path.join(outDir, "picker-open.png") });
  await page.evaluate(fs.readFileSync(req.resolve("axe-core/axe.min.js"), "utf8"));
  const axeBad = [];
  for (const theme of ["dark", "mono-ink", "oled-black", "light"]) {
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    await page.waitForTimeout(500);
    const v = await page.evaluate(async () => (await window.axe.run(document.querySelector("#run"), { resultTypes: ["violations"] })).violations.map(x => x.id + ": " + x.nodes.map(n => n.target.join(" ")).join(" | ")));
    if (v.length) axeBad.push(theme + " -> " + v.join("; "));
  }
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  rec("axe finds no violations in the composer + open picker, in all 4 themes", axeBad.length === 0, axeBad.join(" || "));
  await input.press("Enter");
  rec("Enter picks the file and does NOT send the task", (await input.inputValue()) === "explain @src/agent.ts " && received.length === 0, JSON.stringify(await input.inputValue()));
  rec("the list closes after picking", await list.isHidden());
  // Escape closes without picking
  await input.pressSequentially("and @read"); await page.waitForSelector("#mention-list:not([hidden])");
  await input.press("Escape"); rec("Escape closes the list", await list.isHidden());
  // ArrowDown moves the highlight
  for (let i = 0; i < 5; i++) await input.press("Backspace");
  await input.pressSequentially("@s"); await page.waitForSelector("#mention-list:not([hidden])");
  const n = await page.locator(".mention-option").count();
  await input.press("ArrowDown");
  const sel = await page.locator(".mention-option.selected").count(); const activeId = await input.getAttribute("aria-activedescendant");
  rec("ArrowDown highlights one row and sets aria-activedescendant", n >= 2 && sel === 1 && activeId === "mention-option-1", `${n} rows, active=${activeId}`);
  await input.press("Escape");
  // Now send a message that mentions agent.ts and the protected .env
  await input.fill("what is in @src/agent.ts and @.env ?");
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("Got it."), null, {timeout:20000});
  const sent = received.join("\n");
  rec("the file's text reached the model", sent.includes("MARKER_AGENT_TEXT"));
  rec("the protected .env text did NOT reach the model", !sent.includes("SUPER_SECRET_VALUE"));
  const logText = await page.locator("#event-log").innerText();
  rec("the person is told the .env mention was skipped", /Could not attach @\.env/.test(logText), (logText.match(/Could not attach[^\n]*/)||[""])[0]);
  await page.screenshot({ path: path.join(outDir, "after-send.png") });
  // A folder: the list offers it, and mentioning it sends the names of its files, not their text.
  await input.fill(""); await input.pressSequentially("@tool"); await page.waitForSelector("#mention-list:not([hidden])");
  rec("the list offers a folder, shown with a trailing slash", (await page.locator(".mention-name").allTextContents()).includes("tools/"));
  await input.fill("what is in @src/tools/ ?");
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  const before = received.length;
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 2, {timeout:20000});
  const folderSent = received.slice(before).join("\n");
  rec("the folder's file names reached the model", folderSent.includes("src/tools/readFile.ts"));
  rec("the folder's file text did NOT reach the model", !folderSent.includes("export const x = 1"));
  // A line range and /edit: only the named lines reach the model, numbered, and the request says where.
  await input.fill("/edit src/tools/readFile.ts:1-1 add a comment above this line");
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  const beforeEdit = received.length;
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 3, {timeout:20000});
  const editSent = received.slice(beforeEdit).join("\n");
  rec("/edit sends the numbered line", editSent.includes("1: export const x = 1;"));
  rec("/edit tells the model which lines and what to do", editSent.includes("lines 1 to 1 of src/tools/readFile.ts") && editSent.includes("add a comment above this line"));
  // /import-skill: a preview first, saved only with --yes, and the model is never involved.
  const skillSrc = fs.mkdtempSync(path.join(os.tmpdir(), "la-skill-src-"));
  fs.writeFileSync(path.join(skillSrc, "SKILL.md"), "---\nname: Tide Table\ndescription: Tell the tide times for a harbour.\n---\n\nUse the harbour name and answer in one line.\n");
  const beforeSkill = received.length;
  await input.fill(`/import-skill ${skillSrc}`);
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("Nothing is saved yet"), null, {timeout:20000});
  rec("/import-skill shows a preview and saves nothing", !fs.existsSync(path.join(ws, ".localagent/skills/tide-table")));
  await input.fill(`/import-skill ${skillSrc} --yes`);
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction(() => document.body.innerText.includes("Saved the skill"), null, {timeout:20000});
  rec("/import-skill --yes saves the skill in the workspace", fs.readFileSync(path.join(ws, ".localagent/skills/tide-table/SKILL.md"), "utf8").includes("triggers: [tide table]"));
  rec("/import-skill never reached the model", received.length === beforeSkill);
  // @codebase: the list offers it, and the places that match the question reach the model.
  await input.fill(""); await input.pressSequentially("@codeb"); await page.waitForSelector("#mention-list:not([hidden])");
  rec("the list offers @codebase", (await page.locator(".mention-name").allTextContents()).includes("codebase"));
  await input.fill("where is MARKER_AGENT_TEXT defined? @codebase");
  await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  const beforeSearch = received.length;
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 4, {timeout:20000});
  const searchSent = received.slice(beforeSearch).join("\n");
  rec("the matching file and line reached the model", searchSent.includes("src/agent.ts (lines 1-") && searchSent.includes("MARKER_AGENT_TEXT = 42"));
  rec("the protected .env text did NOT reach the model through @codebase", !searchSent.includes("SUPER_SECRET_VALUE"));
  // A session with no chosen folder runs in the home folder: nothing may be offered or read there.
  const ud2 = fs.mkdtempSync(path.join(os.tmpdir(), "la-mention-ud2-"));
  const app2 = await playwright._electron.launch({ executablePath: electronPath, args: [path.join(ROOT, "dist/electron/main.js"), `--user-data-dir=${ud2}`], cwd: ROOT, env });
  try {
    const page2 = await app2.firstWindow(); await page2.setViewportSize({ width: 1280, height: 820 }).catch(() => {});
    await page2.waitForLoadState("domcontentloaded"); await page2.waitForTimeout(1500);
    for (const sel of ["#onboarding-dismiss", "#whats-new-dismiss"]) if (await page2.locator(sel).isVisible().catch(() => false)) await page2.click(sel);
    await page2.selectOption("#model-select", "custom-server");
    await page2.fill("#base-url", `http://127.0.0.1:${port}/v1`); await page2.fill("#external-model", "fake-model");
    await page2.click("#start-session"); await page2.waitForSelector("#task-input:not([disabled])", { timeout: 20000 });
    const input2 = page2.locator("#task-input");
    await input2.click(); await input2.pressSequentially("@");
    await page2.waitForTimeout(800);
    rec("with no workspace folder, the @ list stays closed", await page2.locator("#mention-list").isHidden());
    const before = received.length;
    await input2.fill("what is in @docs/notes.md ?"); await input2.press("Enter");
    await page2.waitForFunction(() => document.body.innerText.includes("Got it."), null, { timeout: 20000 });
    rec("with no workspace folder, no file is attached", !received.slice(before).join("\n").includes("Attached file"));
    rec("with no workspace folder, the person is told to choose one", /No files were attached/.test(await page2.locator("#event-log").innerText()));
  } finally { await app2.close().catch(() => {}); fs.rmSync(ud2, { recursive: true, force: true }); }
  code = results.every(Boolean) ? 0 : 1;
} catch (e) { console.error("ERROR", e); code = 2; } finally { await app.close().catch(()=>{}); server.close(); fs.rmSync(ws,{recursive:true,force:true}); fs.rmSync(ud,{recursive:true,force:true}); }
console.log(code === 0 ? "ALL PASS" : "FAILED"); process.exit(code);
