#!/usr/bin/env node
// Checks that every security finding marked fixed still has its fix and its test
// in the code. scripts/security-findings.json lists, for each finding, a piece of
// text ("needle") that must appear in the file that holds the fix and in the
// file that tests it. Deleting a fix, deleting its test, or renaming either
// without updating the list fails this check. `npm test` runs it.
//
//   npm run check:security
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Returns one problem text per missing file or missing needle. An empty list means every fixed finding is still covered. */
export function checkFindings(root, manifest) {
  const problems = [];
  for (const f of manifest.findings) {
    if (f.status === "open") continue; // an open finding has no fix to check yet
    const label = `#${f.id} ${f.fingerprint}`;
    if (!Array.isArray(f.tests) || f.tests.length === 0) problems.push(`${label}: no test is listed`);
    if (!Array.isArray(f.code) || f.code.length === 0) problems.push(`${label}: no code is listed`);
    for (const [kind, entries] of [["code", f.code ?? []], ["test", f.tests ?? []]]) {
      for (const { file, needle } of entries) {
        const full = path.join(root, file);
        if (!fs.existsSync(full)) {
          problems.push(`${label}: the ${kind} file ${file} is missing`);
          continue;
        }
        if (!fs.readFileSync(full, "utf8").includes(needle)) problems.push(`${label}: ${file} no longer contains "${needle}"`);
      }
    }
  }
  return problems;
}

export function loadManifest(root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, "scripts", "security-findings.json"), "utf8"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = loadManifest();
  const problems = checkFindings(ROOT, manifest);
  const by = (s) => manifest.findings.filter((f) => f.status === s).length;
  console.log(`Findings: ${by("fixed")} fixed, ${by("partial")} partly fixed, ${by("open")} open.`);
  for (const f of manifest.findings.filter((x) => x.status !== "fixed")) console.log(`  ${f.status.toUpperCase()}  #${f.id} ${f.fingerprint}${f.note ? ` - ${f.note}` : ""}`);
  if (problems.length > 0) {
    console.error(`\n${problems.length} problem(s):`);
    for (const p of problems) console.error(`  FAIL - ${p}`);
    process.exit(1);
  }
  console.log("Every fixed finding still has its code and its test.");
}
