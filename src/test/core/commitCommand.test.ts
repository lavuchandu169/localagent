import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import { commitCommands, commitTask, fallbackCommitMessage, sanitizeCommitMessage, shellQuote } from "../../commitCommand.js";
import { resolveSlashCommand } from "../../slashCommands.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
const dirs: string[] = [];
const make = async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-commit-"));
  dirs.push(d);
  return d;
};

console.log("/commit:");
try {
  check("a plain name is left as it is (single quotes would break cmd.exe); a name with a space is quoted", shellQuote("src/a-b_c.ts") === "src/a-b_c.ts" && shellQuote("a b.txt") === "'a b.txt'" && shellQuote("it's.txt") === `'it'\\''s.txt'`);
  check("no folder: it says to open one", !(await commitTask(null)).ok);

  const root = await make();
  git(root, "init", "-q");
  await fs.writeFile(path.join(root, "app.py"), "print(1)\n");
  await fs.writeFile(path.join(root, ".env"), "TOKEN=old\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");
  const clean = await commitTask(root);
  check("no changes: it says so", !clean.ok && clean.message.includes("no uncommitted changes"));

  await fs.writeFile(path.join(root, "app.py"), "print(2)\n");
  await fs.writeFile(path.join(root, ".env"), "TOKEN=sk-live-0123456789abcdefghijklmnop\n");
  await fs.writeFile(path.join(root, "new-file.txt"), "x\n");
  const r = await commitTask(root, "mention the fix");
  check("the task holds the diff, the file list, the push ban and the hint", r.ok && r.task.includes("print(2)") && r.task.includes("git add -- app.py new-file.txt") && r.task.includes("Do not run git push") && r.task.includes("mention the fix"));
  check("protected files and secrets are never listed or sent", r.ok && !r.task.includes(".env") && !r.task.includes("sk-live"));
  check("the request is last", r.ok && r.task.trimEnd().split("\n").pop()!.startsWith("Add only those files"));

  // The command never runs git commit itself and never changes the repository.
  check("the repository is unchanged by building the task", git(root, "log", "--oneline").toString().trim().split("\n").length === 1 && git(root, "diff", "--cached", "--name-only").toString().trim() === "");

  const only = await make();
  git(only, "init", "-q");
  await fs.writeFile(path.join(only, ".env"), "A=1\n");
  git(only, "add", "-f", ".env");
  git(only, "commit", "-q", "-m", "x");
  await fs.writeFile(path.join(only, ".env"), "A=2\n");
  const protectedOnly = await commitTask(only);
  check("only protected files changed: nothing to commit", !protectedOnly.ok && protectedOnly.message.includes("protected"));

  const many = await make();
  git(many, "init", "-q");
  for (let i = 0; i < 45; i++) await fs.writeFile(path.join(many, `f${i}.txt`), "x\n");
  const big = await commitTask(many);
  check("more than 40 files is refused with a plain message", !big.ok && big.message.includes("40"));

  const hostile = await make();
  git(hostile, "init", "-q");
  await fs.writeFile(path.join(hostile, "a.txt"), "x\n");
  git(hostile, "config", "filter.x.clean", "touch /tmp/pwned-by-commit-test");
  const refused = await commitTask(hostile);
  check("a repository config that can run a program is refused", !refused.ok && refused.message.includes("/commit"));

  // Windows cannot create a file name with a line break.
  if (process.platform !== "win32") {
    const nl = await make();
    git(nl, "init", "-q");
    await fs.writeFile(path.join(nl, "bad\nname.txt"), "x\n");
    const nlr = await commitTask(nl);
    check("a file name with a line break is refused", !nlr.ok && nlr.message.includes("unusual name"));
  }

  const odd = await make();
  git(odd, "init", "-q");
  for (const name of ["it's.txt", "a;b.txt", "$(x).txt", "a&b.txt", "a`b.txt"]) {
    await fs.writeFile(path.join(odd, name), "x\n");
    const res = await commitTask(odd);
    check(`the name ${JSON.stringify(name)} is refused`, !res.ok && res.message.includes("unusual name"));
    await fs.rm(path.join(odd, name));
  }
  const okName = await make();
  git(okName, "init", "-q");
  await fs.mkdir(path.join(okName, "src"));
  await fs.writeFile(path.join(okName, "src", "my-file_v2.test.ts"), "x\n");
  const okRes = await commitTask(okName);
  check("a normal name with a folder, dash and dots is accepted", okRes.ok && okRes.task.includes("git add -- src/my-file_v2.test.ts"));

  const viaSlash = await resolveSlashCommand("/commit", undefined, undefined, root);
  check("/commit resolves to a task named commit", viaSlash.kind === "task" && viaSlash.command === "commit");
  const noFolder = await resolveSlashCommand("/commit", undefined, undefined, null);
  check("/commit without a folder is a message", noFolder.kind === "message");

  const custom = await make();
  const cmds = await make();
  await fs.writeFile(path.join(cmds, "commit.md"), "# My commit\n\nCommit $ARGUMENTS.\n");
  const overridden = await resolveSlashCommand("/commit now", cmds, undefined, root);
  check("your own commit.md replaces the built-in", overridden.kind === "task" && overridden.task.includes("Commit now."));
  void custom;
} catch (err) {
  failures++;
  console.error("  FAIL - crashed:", err);
}

console.log("\nThe model's message, made safe:");
{
  const m = sanitizeCommitMessage("```text\nAdd a login page; fix `rm -rf` $(whoami) \"x\" | cat > /etc/passwd & echo %PATH%\n\nIt was missing.\nSecond line.\n```");
  check("code fences are dropped and only plain marks stay", m !== null && m[0] === "Add a login page; fix rm -rf (whoami) x cat / etc / passwd echo PATH" .replace("/ etc / passwd", "/etc/passwd") && m.slice(1).join("|") === "It was missing.|Second line.");
  const all = (m ?? []).join("");
  check("nothing a shell reads inside double quotes survives", !/[`$"\\|&<>%!^]/.test(all));
  check("the subject is cut to 70 characters", (sanitizeCommitMessage("x".repeat(200))?.[0] ?? "").length === 70);
  const longSubject = sanitizeCommitMessage("Add a new route to the home page that displays the user's bookings first of all")?.[0] ?? "";
  check("a long subject is cut at a word, not inside one", longSubject === "Add a new route to the home page that displays the user's bookings" && longSubject.length <= 70);
  check("at most 6 body lines", (sanitizeCommitMessage(["s", ...Array.from({ length: 20 }, (_, i) => `line ${i}`)].join("\n"))?.length ?? 0) === 7);
  check("a reply with nothing usable gives null", sanitizeCommitMessage("!!! ``` $$$ \n\n") === null && sanitizeCommitMessage("") === null);
  check("letters in other languages are kept", sanitizeCommitMessage("Korrigiere Größe é")?.[0] === "Korrigiere Größe é");
  check("the fallback names up to three files, else the count", fallbackCommitMessage(["src/a.ts", "b.md"])[0] === "Update a.ts, b.md" && fallbackCommitMessage(["a", "b", "c", "d"])[0] === "Update 4 files");
  const [add, commit] = commitCommands(["a.txt", "src/b c.ts"], ["Fix it", "Why: x."]);
  check("the two commands stage the listed files and commit with one -m per line", add === "git add -- a.txt 'src/b c.ts'" && commit === 'git commit -m "Fix it" -m "Why: x."');
}

for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
