#!/usr/bin/env node
// Tests for scripts/store-version.cjs and for how electron-builder.store.cjs uses it.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { storeVersion } = require("./store-version.cjs");

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

check("a beta becomes 1.0.N", storeVersion("0.1.0-beta.242") === "1.0.242");
check("a higher beta gives a higher version", storeVersion("0.1.0-beta.243") === "1.0.243");
check("the beta number is compared as a number, not as text", storeVersion("0.1.0-beta.1000") === "1.0.1000");
check("the first part is not 0", !storeVersion("0.1.0-beta.5").startsWith("0."));
let threw = false;
let message = "";
try {
  storeVersion("0.1.0");
} catch (err) {
  threw = true;
  message = String(err.message);
}
check("a version that is not a beta throws, so a wrong Store version cannot pass unseen", threw);
threw = false;
try {
  storeVersion("garbage");
} catch {
  threw = true;
}
check("the error says which rule to update", message.includes("No Microsoft Store version rule") && message.includes("store-version.cjs"));
check("a version that does not parse throws", threw);

console.log("\nThe Store build config:");
const pkg = require("../package.json");
const config = require("./electron-builder.store.cjs");
check("the Store build sets the version with extraMetadata", config.extraMetadata?.version === storeVersion(pkg.version));
check("the normal build version is not changed", !pkg.build.extraMetadata || pkg.build.extraMetadata.version === undefined);

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
