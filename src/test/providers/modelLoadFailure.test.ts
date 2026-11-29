import { describeModelLoadFailure } from "../../providers/embeddedLlama.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("describeModelLoadFailure:");
const msg = await describeModelLoadFailure(new Error("Failed to load model"), "/nonexistent/dir/model.gguf");
check("keeps the original cause", msg.includes("Failed to load model"));
check("names the file location", msg.includes("/nonexistent/dir/model.gguf"));
check("names the folder", msg.includes("/nonexistent/dir"));
check("says it is not deleted automatically", msg.includes("not deleted automatically"));
check("suggests a smaller model", msg.includes("smaller model"));
check("handles non-Error values", (await describeModelLoadFailure("boom", "/x/y.gguf")).includes("boom"));

if (failures > 0) process.exit(1);
