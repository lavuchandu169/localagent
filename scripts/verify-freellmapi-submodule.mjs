// Confirms the vendored FreeLLMAPI submodule (see .gitmodules) actually
// checked out — a shallow clone, a fresh checkout that skipped
// `git submodule update --init`, or a bad pin all leave vendor/freellmapi/
// present but empty or wrong, which every later build/host step depends on
// silently working. This is the one place that fails loudly and early.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXPECTED_RELATIVE_PATHS = [
  "vendor/freellmapi/LICENSE",
  "vendor/freellmapi/server/package.json",
  "vendor/freellmapi/shared/package.json",
  "vendor/freellmapi/client/package.json",
  "vendor/freellmapi/desktop/src/server-host.ts",
  "vendor/freellmapi/desktop/src/window.ts",
  "vendor/freellmapi/desktop/src/preload.ts",
  "vendor/freellmapi/desktop/scripts/bundle-server.mjs",
];

export function checkSubmoduleFiles(repoRoot) {
  const checked = EXPECTED_RELATIVE_PATHS.map((p) => path.join(repoRoot, p));
  const missing = checked.filter((p) => !fs.existsSync(p));
  return { checked, missing };
}

/**
 * Security finding "auth-setup-loopback-trust-bypass": the vendored server must create its dashboard
 * account BEFORE it opens its port, and must refuse to adopt an account it did not create. Upstream
 * fixed this on 2026-10-10 (65d63b4b). If the submodule is ever moved back to an older version, any
 * local process could create the first account in the gap after the port opens and become the admin.
 * Returns one problem text per missing piece; an empty list means the fix is present.
 */
export function checkSubmoduleSecurityFix(repoRoot) {
  const file = path.join(repoRoot, "vendor/freellmapi/desktop/src/server-host.ts");
  if (!fs.existsSync(file)) return ["vendor/freellmapi/desktop/src/server-host.ts is missing"];
  const text = fs.readFileSync(file, "utf8");
  const problems = [];
  const claim = text.indexOf("claimMachineAccountIfNeeded();");
  const listen = text.indexOf("await listenWithScan(");
  if (claim === -1) problems.push("the server does not claim its dashboard account at start-up (claimMachineAccountIfNeeded)");
  else if (listen !== -1 && claim > listen) problems.push("the server claims its dashboard account only AFTER it opens its port, which leaves a window for another local process");
  if (!text.includes("refusing to adopt it")) problems.push("the server can adopt a dashboard account it did not create (no 'refusing to adopt it' check)");
  return problems;
}

// Both lines below use fileURLToPath/pathToFileURL, not raw new URL(...)
// construction - a Windows absolute path's drive-letter colon and
// backslashes aren't valid URL syntax verbatim, so new URL(process.argv[1],
// "file:") silently compares false on Windows (this whole block, including
// the actual submodule check, never runs) and new URL(import.meta.url)
// .pathname keeps a leading "/" before the drive letter ("/D:/...") that
// breaks as a filesystem path. Confirmed as the real cause of a Windows
// release build failure - this script's own success log never appeared in
// that build's output at all, meaning the guard below was false the whole
// time, not that the check itself failed.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { missing } = checkSubmoduleFiles(repoRoot);
  if (missing.length > 0) {
    console.error(
      `[verify-freellmapi-submodule] Missing ${missing.length} expected vendored file(s):\n` +
        missing.map((p) => `  - ${p}`).join("\n") +
        `\nRun: git submodule update --init --recursive`
    );
    process.exit(1);
  }
  const securityProblems = checkSubmoduleSecurityFix(repoRoot);
  if (securityProblems.length > 0) {
    console.error(
      `[verify-freellmapi-submodule] The vendored FreeLLMAPI is older than a security fix this app relies on:\n` +
        securityProblems.map((p) => `  - ${p}`).join("\n") +
        `\nUpdate the submodule to a version that includes upstream commit 65d63b4b (2026-10-10) or newer.`
    );
    process.exit(1);
  }
  console.log("[verify-freellmapi-submodule] vendor/freellmapi is present and checked out correctly, with the account-claim security fix.");
}
