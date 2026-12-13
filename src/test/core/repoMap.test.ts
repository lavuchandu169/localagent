import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { buildRepoMap, symbolsOf } from "../../repoMap.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("symbolsOf:");
check("python functions and classes at the top level", JSON.stringify(symbolsOf("a.py", "def one():\n  pass\nclass Two:\n  def method(self): pass\nasync def three(): pass\n")) === JSON.stringify(["one", "Two", "three"]));
check("typescript exports, functions and classes", JSON.stringify(symbolsOf("a.ts", "export const A = 1;\nexport async function b() {}\nclass C {}\nexport interface D {}\n")) === JSON.stringify(["A", "b", "C", "D"]));
check("go functions, methods and types", JSON.stringify(symbolsOf("a.go", "func Run() {}\nfunc (s *S) Do() {}\ntype S struct{}\n")) === JSON.stringify(["Run", "Do", "S"]));
check("rust items", JSON.stringify(symbolsOf("a.rs", "pub fn go() {}\nstruct Item;\n")) === JSON.stringify(["go", "Item"]));
check("a file type with no pattern gives nothing", symbolsOf("a.txt", "def x(): pass").length === 0);

console.log("\nbuildRepoMap:");
const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-repomap-"));
try {
  await fs.mkdir(path.join(root, "src"));
  await fs.mkdir(path.join(root, "node_modules"));
  await fs.writeFile(path.join(root, "src", "core.py"), "def compute_total(items):\n    return sum(items)\nclass Ledger:\n    pass\n");
  await fs.writeFile(path.join(root, "src", "a.py"), "from core import compute_total\ndef page_a():\n    return compute_total([1])\n");
  await fs.writeFile(path.join(root, "src", "b.py"), "from core import Ledger\ndef page_b():\n    return Ledger()\n");
  await fs.writeFile(path.join(root, "src", "lonely.py"), "def lonely_helper():\n    return 1\n");
  await fs.writeFile(path.join(root, ".env"), "SECRET=do-not-show\ndef hidden_secret_fn(): pass\n");
  await fs.writeFile(path.join(root, "secrets.pem"), "-----BEGIN PRIVATE KEY-----\n");
  await fs.writeFile(path.join(root, "node_modules", "dep.js"), "export function dependencyFn() {}\n");
  await fs.symlink(path.join(root, "src", "core.py"), path.join(root, "link.py")).catch(() => {});

  const map = await buildRepoMap(root, 3000);
  const lines = map.split("\n");
  check("it names the functions and classes of a file", map.includes("src/core.py: compute_total, Ledger"));
  check("the file other files use most comes first", lines[1]?.startsWith("src/core.py") === true);
  check("a file nobody uses comes after the used ones", lines.findIndex((l) => l.startsWith("src/lonely.py")) > lines.findIndex((l) => l.startsWith("src/a.py")));
  check("a protected file is never read or named", !map.includes("hidden_secret_fn") && !map.includes(".env") && !map.includes("do-not-show"));
  check("an ignored folder is left out", !map.includes("dependencyFn") && !map.includes("node_modules"));
  check("a link is not followed or listed twice", !map.includes("link.py"));

  const capped = await buildRepoMap(root, 175);
  check("the whole result, header included, stays inside the size cap", capped.length > 0 && capped.length <= 175 && capped.split("\n").length < lines.length);
  check("a cap too small for one line gives no map", (await buildRepoMap(root, 100)) === "");

  const small = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-repomap-small-"));
  await fs.writeFile(path.join(small, "only.py"), "def x(): pass\n");
  check("a project with very little code gets no map", (await buildRepoMap(small, 3000)) === "");
  await fs.rm(small, { recursive: true, force: true });
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
