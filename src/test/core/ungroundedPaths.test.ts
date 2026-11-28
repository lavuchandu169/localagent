import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathsNamedIn, missingPathsNamedIn, closestRealPaths, ungroundedPathsNudge, asksAboutThisProject, ungroundedWarning } from "../../ungroundedPaths.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("pathsNamedIn:");
{
  const text = "The logic is in **`src/retry/retry.ts`** and tested in src/retry/retry.spec.ts. See https://example.com/docs/a.js and (src/a/b.js).";
  const found = pathsNamedIn(text);
  check("a path in backticks is found", found.includes("src/retry/retry.ts"));
  check("a bare path in a sentence is found", found.includes("src/retry/retry.spec.ts"));
  check("a path in brackets is found", found.includes("src/a/b.js"));
  check("the tail of a web address is not a path", !found.some((p) => p.includes("example.com") || p.includes("docs/a.js")));
  check("a bare file name with no folder is not matched", pathsNamedIn("Open retry.js now.").length === 0);
  check("a version number is not a path", pathsNamedIn("Use node 1.2.3 or v4.5/6.7").length === 0);
  check("each path is listed once", pathsNamedIn("src/a/b.js and src/a/b.js").length === 1);
  check("a relative path with ./ is found", pathsNamedIn("run ./scripts/build.mjs").includes("./scripts/build.mjs"));
  check("a sentence-ending dot is not part of the path", pathsNamedIn("It is in src/a/b.js.").includes("src/a/b.js"));
}

console.log("\nungroundedWarning:");
{
  const one = ungroundedWarning(["src/a/b.ts"]);
  check("it starts with Warning: so the screen can style it", one.startsWith("Warning:"));
  check("it names the missing file and says the model may be guessing", one.includes("src/a/b.ts") && /may be guessing/.test(one));
  check("one file reads as singular, several as plural", /a file that does not exist/.test(one) && /files that do not exist/.test(ungroundedWarning(["a/b.ts", "c/d.ts"])));
}

console.log("\nbare file names:");
{
  check("a bare name is ignored by default", pathsNamedIn("See payment.config.ts for it.").length === 0);
  check("a bare name is found when asked for", pathsNamedIn("See `payment.config.ts` and retry.js.", { bareNames: true }).join() === "payment.config.ts,retry.js");
  check("the file name inside a path is not listed again as a bare name", pathsNamedIn("In src/a/retry.js it is.", { bareNames: true }).join() === "src/a/retry.js");
  check("a web address is not a bare name", pathsNamedIn("Visit example.com or https://x.io/a.js", { bareNames: true }).length === 0);
  check("a plain word with a dot is not a file", pathsNamedIn("Use e.g. this, i.e. that.", { bareNames: true }).length === 0);
  check("package.json and tsconfig.json count as names", pathsNamedIn("Edit package.json and tsconfig.json.", { bareNames: true }).length === 2);
  check("a question about this project is recognised", asksAboutThisProject("How does payment retry work in this project?") && asksAboutThisProject("Explain the codebase") && asksAboutThisProject("what does my repo do"));
  check("a general question is not", !asksAboutThisProject("How do I write a for loop in Python?") && !asksAboutThisProject("Create tsconfig.json for me"));
}

console.log("\nmissingPathsNamedIn:");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "la-ungrounded-"));
  try {
    await fs.mkdir(path.join(root, "src/payments"), { recursive: true });
    await fs.writeFile(path.join(root, "src/payments/retry.js"), "x");
    const reply = "It is in src/payments/retry.js and src/retry/retry.ts.";
    const missing = await missingPathsNamedIn(reply, "How does retry work?", root);
    check("only the invented path is missing", missing.length === 1 && missing[0] === "src/retry/retry.ts");
    check("a path the user's own message names is not counted", (await missingPathsNamedIn("I will create src/new/file.ts", "Please create src/new/file.ts", root)).length === 0);
    check("a path outside the workspace is not judged", (await missingPathsNamedIn("see ../../etc/hosts.txt", "q", root)).length === 0);
    check("a reply with no paths has none missing", (await missingPathsNamedIn("The retry limit is 4.", "q", root)).length === 0);
    const many = Array.from({ length: 9 }, (_, i) => `src/x/f${i}.ts`).join(" ");
    check("the list is capped", (await missingPathsNamedIn(many, "q", root)).length === 5);
    const bare = await missingPathsNamedIn("See payment.config.ts and retry.js.", "q", root, { bareNames: true });
    check("an invented bare name is missing, a real one is not", bare.join() === "payment.config.ts");
    check("bare names are not checked unless asked for", (await missingPathsNamedIn("See payment.config.ts.", "q", root)).length === 0);
    check("a bare name the user's message or a tool call used is not counted", (await missingPathsNamedIn("See payment.config.ts.", "make payment.config.ts", root, { bareNames: true })).length === 0);
    check("the nudge names the missing files and the tools to use", /src\/retry\/retry\.ts/.test(ungroundedPathsNudge(["src/retry/retry.ts"])) && /find_files/.test(ungroundedPathsNudge(["a/b.c"])));
    console.log("\nclosestRealPaths:");
    await fs.mkdir(path.join(root, "src/auth"), { recursive: true });
    await fs.writeFile(path.join(root, "src/auth/retry.js"), "y");
    await fs.mkdir(path.join(root, "node_modules/x"), { recursive: true });
    await fs.writeFile(path.join(root, "node_modules/x/other.js"), "z");
    const close = await closestRealPaths(["src/retry/retry.ts", "src/payments/retry.ts", "src/nothing/zzz.ts", "lib/other.js"], root);
    check("the same name with another extension is found", close["src/payments/retry.ts"] === "src/payments/retry.js");
    check("the file sharing the most folders wins over another with the same name", close["src/payments/retry.ts"] === "src/payments/retry.js" && close["src/retry/retry.ts"] !== undefined);
    check("a name that matches nothing has no suggestion", close["src/nothing/zzz.ts"] === undefined);
    check("dependency folders are not searched", close["lib/other.js"] === undefined);
    const note = ungroundedPathsNudge(["src/payments/retry.ts"], close);
    check("the note says which real file was probably meant", note.includes("src/payments/retry.ts (the real file is src/payments/retry.js)"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
