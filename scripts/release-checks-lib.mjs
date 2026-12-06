// The plan and the summary of scripts/release-checks.mjs, kept apart so scripts/release-checks.test.mjs
// can test them without running a build or opening the app.

/**
 * The steps, in order. Order matters: the unit tests need the database module built for Node, and
 * the checks that open the app need it built for Electron. The step that builds it back for Node
 * is not in this list: the runner always does it at the end, even after a failure.
 */
export function planSteps(options = {}) {
  const steps = [];
  if (!options.skipBuild) steps.push({ id: "build", name: "Build the app", cmd: "npm", args: ["run", "build", "--silent"] });
  steps.push({ id: "node-native", name: "Prepare the database module for Node", cmd: "npm", args: ["rebuild", "better-sqlite3"], setup: true });
  steps.push({ id: "tests", name: "Unit and integration tests", cmd: "npm", args: ["test", "--silent"], needs: "node-native" });
  steps.push({ id: "security", name: "Security findings are covered", cmd: "node", args: ["scripts/security-regressions.mjs"] });
  steps.push({ id: "electron-native", name: "Prepare the database module for Electron", cmd: "npm", args: ["run", "rebuild:native", "--silent"], setup: true });
  steps.push({ id: "ui", name: "Interface smoothness (fake model)", cmd: "node", args: ["scripts/ui-smoothness-check.mjs"], needs: "electron-native", display: true });
  steps.push({ id: "a11y", name: "Accessibility (axe-core and keyboard)", cmd: "node", args: ["scripts/accessibility-check.mjs"], needs: "electron-native", display: true });
  steps.push({ id: "mentions", name: "@ file mentions (fake model, real window)", cmd: "node", args: ["scripts/mention-check.mjs"], needs: "electron-native", display: true });
  steps.push({ id: "memory", name: "Saved memory (fake model, real window)", cmd: "node", args: ["scripts/memory-check.mjs"], needs: "electron-native", display: true });
  steps.push({ id: "helpers", name: "Helper that changes files (fake model, real window)", cmd: "node", args: ["scripts/helpers-check.mjs"], needs: "electron-native", display: true });
  if (options.model) steps.push({ id: "window", name: `Real model in the real window (${options.model})`, cmd: "node", args: ["scripts/real-window-check.mjs", "--model", options.model], needs: "electron-native", display: true });
  if (options.evalTarget) steps.push({ id: "eval", name: `Real-model tasks (${options.evalTarget})`, cmd: "node", args: ["scripts/real-model-eval.mjs", options.evalTarget], needs: "node-native" });
  return steps;
}

/** 0 when every step passed. 1 when one failed. 2 when none failed but one could not run, unless skips are allowed. */
export function exitCodeFor(results, options = {}) {
  if (results.some((r) => r.status === "fail")) return 1;
  if (!options.allowSkip && results.some((r) => r.status === "skip")) return 2;
  return 0;
}

/** The lines printed at the end. */
export function formatSummary(results, options = {}) {
  const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
  const lines = results.map((r) => `${mark[r.status]}  ${r.name}${r.seconds !== undefined ? ` (${r.seconds} s)` : ""}${r.note ? ` - ${r.note}` : ""}`);
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  const passed = results.filter((r) => r.status === "pass").length;
  const code = exitCodeFor(results, options);
  const verdict = code === 0 ? "Ready: every check passed." : code === 1 ? "Not ready: a check failed." : "Not checked: a step could not run. Fix the note above, or pass --allow-skip if you accept that.";
  return [...lines, "", `${passed} passed, ${failed} failed, ${skipped} skipped. ${verdict}`].join("\n");
}

/** Which of the steps cannot run here, and why. `have` says what is installed. */
export function missingPrerequisites(steps, have) {
  const notes = new Map();
  for (const step of steps) {
    if (step.display && !have.display) notes.set(step.id, "needs a screen (a desktop session), which this machine does not have");
    else if ((step.id === "ui" || step.id === "window" || step.id === "mentions" || step.id === "memory" || step.id === "helpers") && !have.playwright) notes.set(step.id, "needs playwright-core: npm install --no-save playwright-core axe-core");
    else if ((step.id === "a11y" || step.id === "mentions") && (!have.playwright || !have.axe)) notes.set(step.id, "needs playwright-core and axe-core: npm install --no-save playwright-core axe-core");
    else if (step.id === "window" && !have.model) notes.set(step.id, "the model is not downloaded yet: start it once in the app");
  }
  return notes;
}
