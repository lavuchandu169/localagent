import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFindings, loadManifest } from "./security-regressions.mjs";

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

console.log("the real findings list:");
{
  const manifest = loadManifest(ROOT);
  const problems = checkFindings(ROOT, manifest);
  check("every fixed finding still has its code and its test", problems.length === 0 || (console.error(problems.join("\n")), false));
  check("finding numbers are unique", new Set(manifest.findings.map((f) => f.id)).size === manifest.findings.length);
  check("fingerprints are unique", new Set(manifest.findings.map((f) => f.fingerprint)).size === manifest.findings.length);
  check("the open and partly fixed findings are still listed", manifest.findings.some((f) => f.status === "open") && manifest.findings.some((f) => f.status === "partial"));
  check("every fixed finding lists at least one test", manifest.findings.filter((f) => f.status !== "open").every((f) => f.tests.length > 0));
  const testFiles = manifest.findings.flatMap((f) => f.tests.map((t) => t.file));
  check("every listed test file is one that npm test runs", testFiles.every((f) => /^src\/test\/.+\.test\.ts$/.test(f) || /^scripts\/.+\.test\.mjs$/.test(f)));
}

console.log("\nthe check can fail:");
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "la-secreg-"));
  try {
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src/fix.ts"), "// the fix: guard-abc\\n");
    fs.writeFileSync(path.join(root, "src/fix.test.ts"), "check('guard-abc works')\\n");
    const finding = { id: 1, fingerprint: "x", status: "fixed", code: [{ file: "src/fix.ts", needle: "guard-abc" }], tests: [{ file: "src/fix.test.ts", needle: "guard-abc" }] };
    const run = (f) => checkFindings(root, { findings: [f] });
    check("a finding with its fix and its test passes", run(finding).length === 0);
    check("a fix whose text was removed fails", run({ ...finding, code: [{ file: "src/fix.ts", needle: "guard-xyz" }] }).some((p) => /no longer contains/.test(p)));
    check("a test whose text was removed fails", run({ ...finding, tests: [{ file: "src/fix.test.ts", needle: "other" }] }).some((p) => /no longer contains/.test(p)));
    check("a deleted code file fails", run({ ...finding, code: [{ file: "src/gone.ts", needle: "guard-abc" }] }).some((p) => /is missing/.test(p)));
    check("a deleted test file fails", run({ ...finding, tests: [{ file: "src/gone.test.ts", needle: "guard-abc" }] }).some((p) => /is missing/.test(p)));
    check("a fixed finding with no test listed fails", run({ ...finding, tests: [] }).some((p) => /no test is listed/.test(p)));
    check("a fixed finding with no code listed fails", run({ ...finding, code: [] }).some((p) => /no code is listed/.test(p)));
    check("an open finding is not checked", run({ ...finding, status: "open", code: [], tests: [] }).length === 0);
    check("a partly fixed finding is checked like a fixed one", run({ ...finding, status: "partial", tests: [] }).length > 0);
    check("several problems are all reported", run({ ...finding, code: [{ file: "src/fix.ts", needle: "no" }], tests: [{ file: "src/fix.test.ts", needle: "no" }] }).length === 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
