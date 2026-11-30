import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describeModelLoadFailure, shouldRetryOnCpu } from "../../providers/embeddedLlama.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("describeModelLoadFailure:");
const generic = await describeModelLoadFailure(new Error("The value of size is out of range."), "/nonexistent/dir/model.gguf");
check("keeps the original cause", generic.includes("The value of size is out of range"));
check("names the file location", generic.includes("/nonexistent/dir/model.gguf"));
check("says it is not deleted automatically", generic.includes("not deleted automatically"));
check("points to Settings, not a manual delete", generic.includes("Settings") && generic.includes("Downloaded models"));
check("does not blame memory when the error does not", !/memory|RAM/i.test(generic));
check("does not show a free-memory figure", !/free/i.test(generic));
check("stays short", generic.length < 400);
const mem = await describeModelLoadFailure(new Error("Failed to allocate memory"), "/x/y.gguf");
check("mentions total RAM when the error points at memory", mem.includes("GB of RAM"));
check("handles non-Error values", (await describeModelLoadFailure("boom", "/x/y.gguf")).includes("boom"));

console.log("shouldRetryOnCpu:");
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gguf-"));
const good = path.join(dir, "good.gguf");
const bad = path.join(dir, "bad.gguf");
await fs.writeFile(good, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(16)]));
await fs.writeFile(bad, Buffer.from("not a model"));
check("retries the bare native load error on a valid file", await shouldRetryOnCpu(new Error("Failed to load model"), good));
check("retries a memory error on a valid file", await shouldRetryOnCpu(new Error("failed to allocate VRAM"), good));
check("does not retry a corrupt file", !(await shouldRetryOnCpu(new Error("Failed to load model"), bad)));
check("does not retry a missing file", !(await shouldRetryOnCpu(new Error("Failed to load model"), path.join(dir, "none.gguf"))));
check("does not retry an unrelated error", !(await shouldRetryOnCpu(new Error("The value of size is out of range."), good)));
await fs.rm(dir, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
