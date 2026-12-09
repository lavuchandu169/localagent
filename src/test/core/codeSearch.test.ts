import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { CodeIndex, chunkText, formatHits, indexFor, isRealFileInside, MAX_RESULT_CHARS, tokenize } from "../../codeSearch.js";
import { searchCodeTool } from "../../tools/searchCode.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("tokenize:");
check("splits camelCase and keeps the whole word", JSON.stringify(tokenize("retryPayment")) === JSON.stringify(["retry", "payment", "retrypayment"]));
check("splits snake_case", tokenize("MAX_ATTEMPTS").includes("attempts") && tokenize("MAX_ATTEMPTS").includes("max"));
check("drops stop words and one-letter words", tokenize("where is the a x").length === 0);

console.log("\nchunkText:");
{
  const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1} alpha`).join("\n");
  const chunks = chunkText("a.ts", text);
  check("a long file gives several chunks", chunks.length >= 4);
  check("chunks overlap so a border match is not lost", chunks[1]!.startLine < chunks[0]!.endLine);
  check("the last chunk reaches the end", chunks[chunks.length - 1]!.endLine === 100);
  check("an empty file gives none", chunkText("e.ts", "\n\n  \n").length === 0);
}

console.log("\nCodeIndex ranking:");
{
  const index = new CodeIndex();
  index.addFile("src/payments/retry.js", "// Retry policy for payment calls.\nconst MAX_ATTEMPTS = 4;\nfunction shouldRetry(errorCode, attempt) {\n  return attempt < MAX_ATTEMPTS;\n}\n");
  index.addFile("src/auth/login.js", "// Sign-in handler.\nmodule.exports = function login(user, password) {\n  return Boolean(user && password);\n};\n");
  index.addFile("src/math.js", "function sum(a, b) {\n  return a + b;\n}\n");
  index.finish();
  check("a question in words finds the right file first", index.search("where do we retry a failed payment")[0]?.path === "src/payments/retry.js");
  check("a different topic finds a different file", index.search("how does sign in check the password")[0]?.path === "src/auth/login.js");
  check("camelCase in the code matches words in the question", index.search("should retry")[0]?.path === "src/payments/retry.js");
  check("a word in the folder name counts", index.search("payments")[0]?.path === "src/payments/retry.js");
  check("no match gives no hits", index.search("zebra giraffe").length === 0);
  check("an empty question gives no hits", index.search("the a of").length === 0);
  check("the limit is respected", index.search("function", 1).length <= 1);
}
{
  const index = new CodeIndex();
  const big = Array.from({ length: 200 }, (_, i) => (i % 40 === 0 ? `tokenizer step ${i}` : `filler ${i}`)).join("\n");
  index.addFile("big.ts", big);
  index.finish();
  check("one file gives one hit by default", index.search("tokenizer").length === 1);
  check("perFile lets one file give several", index.search("tokenizer", 6, 5).length > 1);
}

{
  const index = new CodeIndex();
  index.addFile("src/retry.ts", "function retryPayment() {}\n");
  index.addFile("src/test/retry.test.ts", "function retryPayment() {}\n");
  index.finish();
  check("the code ranks above its own test with equal text", index.search("retry payment", 2)[0]?.path === "src/retry.ts");
}

console.log("\nformatHits:");
{
  const hit = { path: "a.ts", startLine: 10, endLine: 11, score: 1, text: "const API_KEY=\"sk-abcdefghijklmnopqrstuvwxyz123456\";\nok" };
  const text = formatHits([hit]);
  check("lines carry their numbers", text.includes("10: ") && text.includes("11: ok"));
  check("secret-like text is redacted", !text.includes("sk-abcdefghijklmnopqrstuvwxyz123456"));
  const many = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, startLine: 1, endLine: 30, score: 1, text: "x".repeat(2000) }));
  check("the result is capped", formatHits(many).length <= MAX_RESULT_CHARS + 500);
}

console.log("\nindexFor and the tool, on a real folder:");
const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-search-"));
const root = path.join(base, "project");
const outside = path.join(base, "outside");
try {
  await fs.mkdir(path.join(root, "src"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(root, "src/retry.js"), "// retry a payment\nconst MAX_ATTEMPTS = 4;\n");
  await fs.writeFile(path.join(root, ".env"), "SECRET_TOKEN_VALUE=hunter2hunter2\n");
  await fs.writeFile(path.join(root, "blob.dat"), Buffer.from([0x68, 0x75, 0x6e, 0x74, 0x65, 0x72, 0, 1, 2]));
  await fs.writeFile(path.join(outside, "leak.txt"), "outsideleakword\n");
  await fs.symlink(outside, path.join(root, "link"));
  const ctx = { workspaceRoot: root, log: () => {} } as never;
  const found = await searchCodeTool.execute({ query: "retry payment" }, ctx);
  check("the tool finds the file", found.ok && (found.output as { files: string[] }).files[0]!.startsWith("src/retry.js"));
  const secret = await searchCodeTool.execute({ query: "hunter2hunter2 secret token value" }, ctx);
  check("a .env file is never searched", secret.ok && (secret.output as { files: string[] }).files.length === 0);
  const leak = await searchCodeTool.execute({ query: "outsideleakword" }, ctx);
  check("a link out of the workspace is never followed", leak.ok && (leak.output as { files: string[] }).files.length === 0);
  const bin = await searchCodeTool.execute({ query: "hunter" }, ctx);
  check("a file with a NUL byte is not searched", bin.ok && (bin.output as { files: string[] }).files.every((f) => !f.startsWith("blob.dat")));
  await fs.writeFile(path.join(root, "src/long.js"), `const filler = "${"x".repeat(354)}"; const API_KEY = "sk-live-abcdefghijklmnopqrstuvwxyz0123456789";\n`);
  const cut = await indexFor(root);
  const longHit = cut.search("filler api key")[0];
  check("a secret near a cut line is redacted in the index, not half-cut", !!longHit && !/sk-live|abcdefghij/.test(longHit.text));
  const realRoot = await fs.realpath(root);
  check("a normal file is inside", await isRealFileInside(realRoot, root, "src/retry.js"));
  check("a path through a link out of the workspace is not", !(await isRealFileInside(realRoot, root, "link/leak.txt")));
  check("a file that does not exist is not", !(await isRealFileInside(realRoot, root, "src/none.js")));
  await fs.symlink(path.join(root, ".env"), path.join(root, "src/innocent.txt"));
  check("a link to a protected file is not", !(await isRealFileInside(realRoot, root, "src/innocent.txt")));
  const empty = await searchCodeTool.execute({ query: "   " }, ctx);
  check("an empty query is an error the model can read", !empty.ok && /needs a query/.test(empty.error ?? ""));
  const before = await indexFor(root);
  check("the index is reused when nothing changed", (await indexFor(root)) === before);
  await fs.writeFile(path.join(root, "src/new.js"), "// brand new zebra feature\n");
  const after = await indexFor(root);
  check("a new file makes a new index", after !== before && after.search("zebra").length === 1);
  const broad = await searchCodeTool.execute({ query: "x" }, { workspaceRoot: os.homedir(), log: () => {} } as never);
  check("the home folder is refused", !broad.ok && /too broad/.test(broad.error ?? ""));
  execFileSync("git", ["init", "-q"], { cwd: root });
  await fs.writeFile(path.join(root, ".gitignore"), "ignored/\n");
  await fs.mkdir(path.join(root, "ignored"), { recursive: true });
  await fs.writeFile(path.join(root, "ignored/skip.js"), "// quokka ignored\n");
  check("a git-ignored folder is not searched", (await indexFor(root)).search("quokka").length === 0);
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed.");
