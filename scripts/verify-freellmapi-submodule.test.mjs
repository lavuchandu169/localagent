import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import { checkSubmoduleFiles, checkSubmoduleSecurityFix } from "./verify-freellmapi-submodule.mjs";

let failures = 0;
function check(name, cond) {
  if (cond) {
    console.log(`  ok - ${name}`);
  } else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("checkSubmoduleFiles:");

{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const root = path.join(__dirname, "..");
  const result = checkSubmoduleFiles(root);
  check("finds every expected vendored file", result.missing.length === 0);
  check("returns the exact list it checked, for a useful error message", result.checked.length === 8);
}

{
  const result = checkSubmoduleFiles("/tmp/definitely-does-not-exist-xyz");
  check("an empty/missing submodule reports every expected file as missing", result.missing.length === 8);
}

console.log("\ncheckSubmoduleSecurityFix:");
{
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  check("the vendored version we ship has the fix", checkSubmoduleSecurityFix(path.join(__dirname, "..")).length === 0);
  const fake = (text) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "la-submodule-"));
    fs.mkdirSync(path.join(root, "vendor/freellmapi/desktop/src"), { recursive: true });
    if (text !== null) fs.writeFileSync(path.join(root, "vendor/freellmapi/desktop/src/server-host.ts"), text);
    return root;
  };
  const fixed = fake("claimMachineAccountIfNeeded();\nconst { server } = await listenWithScan(app);\nthrow new Error('... refusing to adopt it.');");
  const lateClaim = fake("const { server } = await listenWithScan(app);\nclaimMachineAccountIfNeeded();\nthrow new Error('... refusing to adopt it.');");
  const noClaim = fake("const { server } = await listenWithScan(app);\nthrow new Error('... refusing to adopt it.');");
  const noRefusal = fake("claimMachineAccountIfNeeded();\nconst { server } = await listenWithScan(app);");
  try {
    check("a version that claims before it listens and refuses to adopt passes", checkSubmoduleSecurityFix(fixed).length === 0);
    check("a version that claims only after it opens its port fails", checkSubmoduleSecurityFix(lateClaim).some((p) => /AFTER it opens its port/.test(p)));
    check("a version with no start-up claim fails", checkSubmoduleSecurityFix(noClaim).some((p) => /does not claim/.test(p)));
    check("a version that can adopt a foreign account fails", checkSubmoduleSecurityFix(noRefusal).some((p) => /adopt/.test(p)));
    check("a missing file fails", checkSubmoduleSecurityFix(fake(null)).length === 1);
  } finally {
    for (const r of [fixed, lateClaim, noClaim, noRefusal]) fs.rmSync(r, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
