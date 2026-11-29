#!/usr/bin/env node
// Opens the real desktop app and checks that it can be used with a keyboard and a
// screen reader. Two parts:
//   1. axe-core, the standard automated checker, on six screens in all four themes.
//      The limit is zero violations.
//   2. A keyboard test: every control shows where focus is, dialogs keep focus inside
//      and give it back, Escape closes them, and a tab can be closed with Delete.
// It needs a display and the built app, so it is not part of `npm test`.
//
//   npm run build
//   npm install --no-save playwright-core axe-core        (once)
//   npm run rebuild:native                               (the app needs its own database build)
//   npm run check:a11y
//   npm rebuild better-sqlite3                           (back to the Node build, or `npm test` fails)
//
// It uses a temporary data folder, a temporary project and a fake model server.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(ROOT, "package.json"));
let playwright, axeSource;
try {
  playwright = require("playwright-core");
  axeSource = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
} catch {
  console.error("playwright-core or axe-core is not installed. Run `npm install --no-save playwright-core axe-core` and try again.");
  process.exit(2);
}
const electronBinary = { darwin: "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", win32: "node_modules/electron/dist/electron.exe", linux: "node_modules/electron/dist/electron" }[process.platform];
if (!fs.existsSync(path.join(ROOT, "dist/electron/main.js")) || !fs.existsSync(path.join(ROOT, electronBinary))) {
  console.error("The app is not built or Electron is not installed. Run `npm run build` first.");
  process.exit(2);
}

const THEMES = ["dark", "mono-ink", "oled-black", "light"];
const results = []; // { name, ok, detail }
const record = (name, ok, detail = "") => results.push({ name, ok, detail });

const server = http.createServer((req, res) => {
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "fake" }] }));
  } else {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "la-a11y-ws-"));
fs.writeFileSync(path.join(workspace, "AGENTS.md"), "# Rules\n- Use pnpm.\n");

async function launch() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "la-a11y-data-"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await playwright._electron.launch({ executablePath: path.join(ROOT, electronBinary), args: [path.join(ROOT, "dist/electron/main.js"), `--user-data-dir=${userData}`], cwd: ROOT, env });
  await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, workspace);
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1200);
  return { app, page, userData };
}
async function startFakeSession(page) {
  await page.click("#choose-workspace");
  await page.waitForTimeout(300);
  await page.selectOption("#model-select", "custom-server");
  await page.fill("#base-url", `http://127.0.0.1:${port}/v1`);
  await page.fill("#external-model", "fake");
  await page.click("#start-session");
  await page.waitForSelector("#task-input:not([disabled])", { timeout: 20000 });
}

// ---- Part 1: axe on six screens in four themes
{
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(axeSource); // run through the debugger, which the page's content security policy does not apply to
    const violations = new Map(); // rule -> { help, where:Set, sample }
    const audit = async (screen) => {
      for (const theme of THEMES) {
        await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
        await page.waitForTimeout(700); // let entrance animations finish: a half-faded text reads as low contrast
        const found = await page.evaluate(async () => (await axe.run(document, { resultTypes: ["violations"] })).violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, sample: v.nodes[0]?.target.join(" ") ?? "" })));
        for (const v of found) {
          const entry = violations.get(v.id) ?? { help: v.help, impact: v.impact, where: new Set(), sample: v.sample };
          entry.where.add(`${screen}/${theme}`);
          violations.set(v.id, entry);
        }
      }
    };
    await audit("onboarding");
    await page.click("#onboarding-dismiss");
    if (await page.locator("#whats-new-dismiss").isVisible().catch(() => false)) await page.click("#whats-new-dismiss");
    await audit("setup");
    await page.click("#settings-toggle");
    await page.waitForTimeout(300);
    await audit("settings");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await page.keyboard.press("Control+K");
    await page.waitForTimeout(300);
    await audit("palette");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await startFakeSession(page);
    await audit("ready");
    await page.fill("#task-input", "How does this work?");
    await page.press("#task-input", "Enter");
    await page.waitForSelector(".approve-btn:not([disabled])", { timeout: 20000 });
    await page.waitForTimeout(300);
    await audit("approval-card");
    record("axe-core finds no violations (6 screens x 4 themes)", violations.size === 0, [...violations].map(([id, v]) => `${v.impact} ${id}: ${v.help} (${[...v.where].slice(0, 3).join(", ")}) e.g. ${v.sample}`).join("; "));
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

// ---- Part 2: keyboard
{
  const { app, page, userData } = await launch();
  try {
    const focus = () => page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return { id: "BODY", visible: true, inDialog: false };
      const cs = getComputedStyle(e);
      const host = e.closest("#composer-row");
      const hostShadow = host ? getComputedStyle(host).boxShadow !== "none" : false;
      const ring = (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== "none" || hostShadow;
      return { id: e.id || String(e.className).slice(0, 40) || e.tagName, visible: !!ring, inDialog: !!e.closest('[role="dialog"]:not([hidden])') };
    });
    const tabsOutsideDialog = async (n) => {
      let outside = 0;
      for (let i = 0; i < n; i++) {
        await page.keyboard.press("Tab");
        if (!(await focus()).inDialog) outside++;
      }
      return outside;
    };
    // The welcome dialog
    const welcomeFocus = await focus();
    record("the welcome dialog takes focus when it opens", welcomeFocus.inDialog, welcomeFocus.id);
    const welcomeOutside = await tabsOutsideDialog(12);
    record("Tab never leaves the welcome dialog", welcomeOutside === 0, `${welcomeOutside} of 12 presses left it`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    record("Escape closes the welcome dialog", !(await page.locator("#onboarding-overlay").isVisible()));
    if (await page.locator("#onboarding-overlay").isVisible()) await page.click("#onboarding-dismiss");
    if (await page.locator("#whats-new-dismiss").isVisible().catch(() => false)) await page.click("#whats-new-dismiss");
    await page.waitForTimeout(300);
    // Every control shows where focus is
    await page.evaluate(() => document.activeElement?.blur?.());
    const noRing = new Set();
    for (let i = 0; i < 45; i++) {
      await page.keyboard.press("Tab");
      const f = await focus();
      if (!f.visible) noRing.add(f.id);
    }
    record("every control reached by Tab shows where focus is", noRing.size === 0, [...noRing].join(", "));
    // The command palette
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press("Control+K");
    await page.waitForTimeout(300);
    record("Ctrl+K opens the command palette with focus in its search box", (await focus()).id === "command-palette-input");
    await page.keyboard.press("ArrowDown");
    record("the arrow keys move the highlighted option for a screen reader", !!(await page.evaluate(() => document.querySelector("#command-palette-input")?.getAttribute("aria-activedescendant"))));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const afterPalette = await focus();
    record("closing the palette gives focus back (not to nowhere)", afterPalette.id !== "BODY", afterPalette.id);
    // Settings
    await page.focus("#settings-toggle");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(400);
    record("opening Settings moves focus into it", (await focus()).inDialog);
    const settingsOutside = await tabsOutsideDialog(40);
    record("Tab never leaves Settings", settingsOutside === 0, `${settingsOutside} of 40 presses left it`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    record("Escape closes Settings", !(await page.locator("#settings-panel").isVisible()));
    record("closing Settings gives focus back to the Settings button", (await focus()).id === "settings-toggle");
    // Tabs
    await page.click("#tab-strip-new");
    await page.waitForTimeout(300);
    const before = await page.locator('[role="tab"]').count();
    await page.focus('[role="tab"][aria-selected="true"]');
    await page.keyboard.press("Delete");
    await page.waitForTimeout(400);
    const after = await page.locator('[role="tab"]').count();
    record("Delete closes the focused tab", before === 2 && after === 1, `${before} tabs before, ${after} after`);
    record("focus stays on a tab after closing one", (await focus()).id !== "BODY");
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

server.close();
fs.rmSync(workspace, { recursive: true, force: true });
let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? ` — ${r.detail}` : ""}`);
}
console.log(`\n${results.length - failed} of ${results.length} checks passed.`);
process.exit(failed === 0 ? 0 : 1);
