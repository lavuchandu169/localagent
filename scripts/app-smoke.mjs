#!/usr/bin/env node
// Starts the built desktop app and checks that it comes up: the window opens, the preload bridge is
// there, the page has no access to Node, and nothing throws while it loads. It takes about 15 seconds
// and works on macOS, Windows and Linux (on Linux it needs a display, for example xvfb-run).
// CI runs it on Windows, where nothing else opens the app before a release.
//
//   npm run build
//   npm install --no-save playwright-core
//   npm run rebuild:native        (the app needs its own database build)
//   npm run check:smoke
//
// It uses a temporary data folder. Exit code: 0 ok, 1 a check failed, 2 it could not start.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let playwright;
try {
  playwright = createRequire(path.join(ROOT, "package.json"))("playwright-core");
} catch {
  console.error("playwright-core is not installed. Run `npm install --no-save playwright-core` and try again.");
  process.exit(2);
}
const mainFile = path.join(ROOT, "dist", "electron", "main.js");
if (!fs.existsSync(mainFile)) {
  console.error("The app is not built. Run `npm run build` first.");
  process.exit(2);
}
// Playwright finds the Electron binary through the electron package, which works on every platform.
const electronPath = createRequire(path.join(ROOT, "package.json"))("electron");
if (typeof electronPath !== "string" || !fs.existsSync(electronPath)) {
  console.error("Electron is not installed. Run `node node_modules/electron/install.js`.");
  process.exit(2);
}

const results = [];
const record = (name, ok, detail = "") => results.push({ name, ok, detail });
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "la-smoke-"));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
let app;
let exitCode = 1;
try {
  app = await playwright._electron.launch({ executablePath: electronPath, args: [mainFile, `--user-data-dir=${userData}`], cwd: ROOT, env, timeout: 60000 });
  const appVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const info = await app.evaluate(() => ({ electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, platform: process.platform, arch: process.arch }));
  console.log(`Electron ${info.electron} (Chrome ${info.chrome}, Node ${info.node}) on ${info.platform}/${info.arch}, app ${appVersion}`);
  const page = await app.firstWindow({ timeout: 60000 });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e.message ?? e).slice(0, 200)));
  await page.waitForLoadState("domcontentloaded", { timeout: 60000 });
  await page.waitForSelector("#app-shell", { timeout: 30000 });
  await page.waitForTimeout(1500);
  record("the window opens and the app page loads", true);
  record("the page has the app's title", (await page.title()) === "localagent", await page.title());
  const dom = await page.evaluate(() => ({
    bridge: typeof window.agent === "object" && typeof window.agent.startSession === "function" && typeof window.agent.runTask === "function",
    noNode: typeof process === "undefined" && typeof require === "undefined",
    lang: document.documentElement.lang,
    startButton: !!document.querySelector("#start-session"),
    models: document.querySelectorAll("#model-select option").length,
  }));
  record("the preload bridge is there (startSession, runTask)", dom.bridge);
  record("the page has no access to Node", dom.noNode);
  record("the setup form is shown with a list of models", dom.startButton && dom.models > 5, `${dom.models} models`);
  const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  record("exactly one window is open", windows === 1, `${windows} windows`);
  const blocked = await page.evaluate(async () => {
    const seen = [];
    document.addEventListener("securitypolicyviolation", (e) => seen.push(e.violatedDirective));
    const s = document.createElement("script");
    s.textContent = "window.__ran = true";
    document.head.appendChild(s);
    await new Promise((r) => setTimeout(r, 200));
    return { seen, ran: window.__ran === true };
  });
  record("the content security policy blocks an inline script", !blocked.ran && blocked.seen.length > 0, blocked.seen.join(","));
  record("nothing threw while the page loaded", pageErrors.length === 0, pageErrors.join(" | "));
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? ` - ${r.detail}` : ""}`);
  }
  console.log(`\n${results.length - failed} of ${results.length} checks passed.`);
  exitCode = failed === 0 ? 0 : 1;
} catch (err) {
  console.error(`The app could not be started or inspected: ${err instanceof Error ? err.message : err}`);
  exitCode = 2;
} finally {
  await app?.close().catch(() => {});
  fs.rmSync(userData, { recursive: true, force: true });
}
process.exit(exitCode);
