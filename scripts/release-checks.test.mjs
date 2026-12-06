import { planSteps, exitCodeFor, formatSummary, missingPrerequisites } from "./release-checks-lib.mjs";

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("planSteps:");
{
  const ids = (o) => planSteps(o).map((s) => s.id);
  check("the default plan builds, tests, then checks the app", ids({}).join() === "build,node-native,tests,security,electron-native,ui,a11y,mentions,memory,helpers");
  check("--skip-build leaves out the build", !ids({ skipBuild: true }).includes("build"));
  check("--model adds the real-window check after the other app checks", ids({ model: "qwen-coder-7b" }).join() === "build,node-native,tests,security,electron-native,ui,a11y,mentions,memory,helpers,window");
  check("--eval adds the real-model tasks", ids({ evalTarget: "embedded:qwen-coder-3b" }).includes("eval"));
  const plan = planSteps({ model: "qwen-coder-7b", evalTarget: "embedded:qwen-coder-3b" });
  const nativeIndex = plan.findIndex((s) => s.id === "electron-native");
  check("every step that opens the app comes after the Electron build of the database module", plan.filter((s) => s.needs === "electron-native").every((s) => plan.indexOf(s) > nativeIndex));
  check("the unit tests come before the Electron build of the database module", plan.findIndex((s) => s.id === "tests") < nativeIndex);
  check("the Node build of the database module is put in place before the unit tests", plan.findIndex((s) => s.id === "node-native") < plan.findIndex((s) => s.id === "tests"));
  check("the model name is passed to the real-window check", plan.find((s) => s.id === "window").args.includes("qwen-coder-7b"));
  check("every step has a name and a command", plan.every((s) => s.name && s.cmd && Array.isArray(s.args)));
}

console.log("\nexitCodeFor:");
{
  const r = (...statuses) => statuses.map((status, i) => ({ id: String(i), name: `s${i}`, status }));
  check("all passed is 0", exitCodeFor(r("pass", "pass")) === 0);
  check("a failure is 1", exitCodeFor(r("pass", "fail")) === 1);
  check("a failure wins over a skip", exitCodeFor(r("skip", "fail")) === 1);
  check("a skipped step is 2", exitCodeFor(r("pass", "skip")) === 2);
  check("a skipped step is accepted with allowSkip", exitCodeFor(r("pass", "skip"), { allowSkip: true }) === 0);
  check("a failure is still 1 with allowSkip", exitCodeFor(r("fail", "skip"), { allowSkip: true }) === 1);
  check("no steps at all is 0", exitCodeFor([]) === 0);
}

console.log("\nformatSummary:");
{
  const results = [{ name: "Build", status: "pass", seconds: 40 }, { name: "Accessibility", status: "fail", seconds: 70, note: "see the output above" }, { name: "Window", status: "skip", note: "needs a screen" }];
  const text = formatSummary(results);
  check("each step has a line with its result", /PASS  Build \(40 s\)/.test(text) && /FAIL  Accessibility \(70 s\) - see the output above/.test(text) && /SKIP  Window - needs a screen/.test(text));
  check("the counts are right", /1 passed, 1 failed, 1 skipped/.test(text));
  check("a failure says not ready", /Not ready/.test(text));
  check("success says ready", /Ready: every check passed/.test(formatSummary([{ name: "a", status: "pass" }])));
  check("a skip with no failure says not checked and how to accept it", /Not checked/.test(formatSummary([{ name: "a", status: "skip" }])) && /--allow-skip/.test(formatSummary([{ name: "a", status: "skip" }])));
  check("a skip is accepted with allowSkip", /Ready/.test(formatSummary([{ name: "a", status: "skip" }], { allowSkip: true })));
}

console.log("\nmissingPrerequisites:");
{
  const plan = planSteps({ model: "qwen-coder-7b" });
  const all = { display: true, playwright: true, axe: true, model: true };
  check("nothing is missing when everything is there", missingPrerequisites(plan, all).size === 0);
  check("no screen skips every app check", ["ui", "a11y", "mentions", "memory", "helpers", "window"].every((id) => missingPrerequisites(plan, { ...all, display: false }).has(id)) && !missingPrerequisites(plan, { ...all, display: false }).has("tests"));
  check("no playwright skips the app checks and says how to install it", /npm install --no-save playwright-core/.test(missingPrerequisites(plan, { ...all, playwright: false }).get("ui") ?? ""));
  check("no axe skips only the checks that use it (accessibility and mentions)", missingPrerequisites(plan, { ...all, axe: false }).has("a11y") && missingPrerequisites(plan, { ...all, axe: false }).has("mentions") && !missingPrerequisites(plan, { ...all, axe: false }).has("ui"));
  check("a model that is not downloaded skips only the real-window check", missingPrerequisites(plan, { ...all, model: false }).has("window") && !missingPrerequisites(plan, { ...all, model: false }).has("ui"));
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
