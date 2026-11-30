import path from "node:path";
import { isWithin } from "../../workspacePath.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("isWithin:");
const root = path.resolve("/work/Project");
check("a child is within", isWithin(path.join(root, "a", "b.txt"), root, false));
check("the root itself is within", isWithin(root, root, false));
check("a sibling with the same prefix is not within", !isWithin(root + "-other", root, false));
check("case differs: rejected when case-sensitive", !isWithin(path.join(root.toLowerCase(), "a"), root, false));
check("case differs: accepted when case-insensitive", isWithin(path.join(root.toLowerCase(), "a"), root, true));
const fsRoot = path.parse(root).root;
check("a filesystem root contains its children", isWithin(path.join(fsRoot, "x"), fsRoot, false));
if (process.platform === "darwin") {
  check("macOS: the default is case-sensitive", !isWithin(path.join(root.toLowerCase(), "a"), root));
}
check("the default only folds case on Windows", isWithin(path.join(root.toLowerCase(), "a"), root) === (process.platform === "win32"));

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
