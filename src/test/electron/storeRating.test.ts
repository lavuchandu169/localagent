import { canRateOnStore, STORE_PRODUCT_ID, STORE_REVIEW_URL } from "../../electron/storeRating.js";
import { isAllowedExternalUrl } from "../../electron/externalUrl.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("canRateOnStore:");
check("true inside a Microsoft Store package", canRateOnStore({ windowsStore: true }) === true);
check("false in a normal build", canRateOnStore({ windowsStore: false }) === false);
check("false when Electron does not set the flag at all", canRateOnStore({}) === false);

console.log("\nthe review address:");
check("points at the Store's review page", STORE_REVIEW_URL.startsWith("ms-windows-store://review/?ProductId="));
check("uses this app's Store id", STORE_REVIEW_URL.endsWith("9PMG1W6BGZKB") && STORE_PRODUCT_ID === "9PMG1W6BGZKB");
check("is not something the general open-link allowlist would pass (it stays http/https only)", isAllowedExternalUrl(STORE_REVIEW_URL) === false);

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall store rating checks passed");
