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
    // A task that says "READ_EXTRA_FILE <path>" makes the fake model ask for that file with read_file. The next request carries the tool result.
    let last; try { last = JSON.parse(body).messages.at(-1); } catch { last = null; }
    const ask = last?.role === "user" && typeof last.content === "string" ? /READ_EXTRA_FILE (\S+)/.exec(last.content) : null;
    if (ask) {
      rs.write(`data: ${JSON.stringify({choices:[{delta:{tool_calls:[{index:0,id:"call_1",type:"function",function:{name:"read_file",arguments:JSON.stringify({path:ask[1]})}}]}}]})}\n\n`);
      rs.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:"tool_calls"}]})}\n\ndata: [DONE]\n\n`); rs.end(); return;
    }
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
  // Attach a PDF: the text of the PDF reaches the model; a scan with no text is explained.
  const pdfDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-pdf-"));
  const makePdf = (lines) => {
    const content = lines.length ? `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map(l => `(${l}) Tj T*`).join(" ")} ET` : "";
    const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
    let out = "%PDF-1.4\n"; const offs = [];
    objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const x = out.length;
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  };
  fs.writeFileSync(path.join(pdfDir, "cv.pdf"), makePdf(["PDF_MARKER_TEXT Senior Python Developer", "Skills: Python and Go"]));
  fs.writeFileSync(path.join(pdfDir, "scan.pdf"), makePdf([]));
  await app.evaluate(({dialog}, f) => { dialog.showOpenDialog = async () => ({canceled:false, filePaths:[f]}); }, path.join(pdfDir, "cv.pdf"));
  await page.click("#attach-file");
  await page.waitForFunction(() => /cv\.pdf/.test(document.getElementById("attachment-chips")?.innerText || ""), null, {timeout:20000});
  rec("a PDF attached with the button shows as a chip", true);
  const beforePdf = received.length;
  await input.fill("what does the attachment say?"); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 5, {timeout:20000});
  const pdfSent = received.slice(beforePdf).join("\n");
  rec("the text of the PDF reached the model", pdfSent.includes("PDF_MARKER_TEXT Senior Python Developer") && pdfSent.includes("Skills: Python and Go"));
  await app.evaluate(({dialog}, f) => { dialog.showOpenDialog = async () => ({canceled:false, filePaths:[f]}); }, path.join(pdfDir, "scan.pdf"));
  await page.click("#attach-file");
  await page.waitForFunction(() => /no text in it/.test(document.body.innerText), null, {timeout:20000});
  rec("a PDF with no text is explained to the person", true);
  rec("the old 'not a recognized image' message is gone", !/not a recognized image/.test(await page.locator("body").innerText()));

  // /folders: add an extra folder, and the agent reads it through the real read_file tool. Protected files and folders that were not added stay refused.
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), "la-extra-")); const other = fs.mkdtempSync(path.join(os.tmpdir(), "la-other-"));
  fs.writeFileSync(path.join(extra, "notes.txt"), "EXTRA_MARKER_TEXT remember the milk\n");
  fs.writeFileSync(path.join(extra, ".env"), "EXTRA_SECRET=EXTRA_SECRET_VALUE\n");
  fs.writeFileSync(path.join(other, "private.txt"), "OTHER_MARKER_TEXT\n");
  const slash = async (text, wait) => { await input.fill(text); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{}); await input.press("Enter"); await page.waitForFunction(wait, null, {timeout:20000}); };
  const beforeFolders = received.length;
  await slash(`/folders add ${os.homedir()}`, () => /Not added/.test(document.body.innerText));
  rec("/folders refuses the home folder", true);
  await slash(`/folders add ${extra}`, () => /Added .*la-extra-/.test(document.body.innerText));
  rec("/folders add accepts a folder", true);
  rec("the list is stored in the app data folder, not the project", fs.readFileSync(path.join(ud, "extra-folders.json"), "utf8").includes(path.basename(extra)) && !fs.existsSync(path.join(ws, ".localagent/extra-folders.json")));
  rec("the /folders commands never reached the model", received.length === beforeFolders);
  const beforeRead = received.length;
  await input.fill(`READ_EXTRA_FILE ${path.join(extra, "notes.txt")}`); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 6, {timeout:30000});
  const toolMsg = (() => { try { return JSON.parse(received.slice(beforeRead).at(-1)).messages.filter(m => m.role === "tool").at(-1)?.content ?? "(no tool message)"; } catch { return "(unparsed)"; } })();
  rec("the agent read a file in the extra folder", received.slice(beforeRead).join("\n").includes("EXTRA_MARKER_TEXT remember the milk"), String(toolMsg).slice(0, 300));
  const beforeEnv = received.length;
  await input.fill(`READ_EXTRA_FILE ${path.join(extra, ".env")}`); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 7, {timeout:30000});
  rec("a protected file in the extra folder did NOT reach the model", !received.slice(beforeEnv).join("\n").includes("EXTRA_SECRET_VALUE"));
  const beforeOther = received.length;
  await input.fill(`READ_EXTRA_FILE ${path.join(other, "private.txt")}`); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 8, {timeout:30000});
  rec("a folder that was not added did NOT reach the model", !received.slice(beforeOther).join("\n").includes("OTHER_MARKER_TEXT"));
  await slash(`/folders remove ${extra}`, () => /Removed\./.test(document.body.innerText));
  const beforeGone = received.length;
  await input.fill(`READ_EXTRA_FILE ${path.join(extra, "notes.txt")}`); await page.waitForTimeout(150); await input.press("Escape").catch(()=>{});
  await input.press("Enter");
  await page.waitForFunction((n) => (document.body.innerText.match(/Got it\./g) || []).length >= n, 9, {timeout:30000});
  // Each request carries the whole conversation, so look at the newest tool result only.
  const goneMsg = (() => { try { return String(JSON.parse(received.at(-1)).messages.filter(m => m.role === "tool").at(-1)?.content ?? ""); } catch { return ""; } })();
  rec("after /folders remove the folder is refused again", received.length > beforeGone && /"ok":false/.test(goneMsg) && !goneMsg.includes("EXTRA_MARKER_TEXT"), goneMsg.slice(0, 160));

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
} catch (e) { console.error("ERROR", e); code = 2; } finally { await app.close().catch(()=>{}); server.close(); fs.rmSync(ws,{recursive:true,force:true}); for (const d of fs.readdirSync(os.tmpdir())) if (/^la-(pdf|extra|other)-/.test(d)) fs.rmSync(path.join(os.tmpdir(), d), {recursive:true,force:true}); fs.rmSync(ud,{recursive:true,force:true}); }
console.log(code === 0 ? "ALL PASS" : "FAILED"); process.exit(code);
