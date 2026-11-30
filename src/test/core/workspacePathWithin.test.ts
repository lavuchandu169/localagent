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

// A fold that is wider than NTFS's own lets two different folders compare as the same one.
const w = path.resolve("/work/PROJ-k");
check("the Kelvin sign is not folded to k, even when folding case", !isWithin(path.join(path.resolve("/work/PROJ-\u212A"), "a"), w, true));
check("the Kelvin sign root does not contain an ASCII k child", !isWithin(path.join(w, "a"), path.resolve("/work/PROJ-\u212A"), true));
check("a dotted capital I is not folded to i, even when folding case", !isWithin(path.join(path.resolve("/work/\u0130stanbul"), "a"), path.resolve("/work/istanbul"), true));
check("a capital sharp s is not folded to the small one", !isWithin(path.join(path.resolve("/work/\u1E9Estra"), "a"), path.resolve("/work/\u00DFstra"), true));
check("ASCII case is still folded when asked", isWithin(path.join(path.resolve("/WORK/proj"), "a"), path.resolve("/work/PROJ"), true));
check("a drive letter in either case still matches when folding", isWithin(`c:${path.sep}Users${path.sep}x${path.sep}a`, `C:${path.sep}Users${path.sep}x`, true));
check("the same non-ASCII name still matches itself when folding", isWithin(path.join(path.resolve("/work/\u00C9cole"), "a"), path.resolve("/work/\u00C9cole"), true));

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
