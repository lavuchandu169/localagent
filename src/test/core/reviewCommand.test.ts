import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import { reviewTask } from "../../reviewCommand.js";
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
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-review-"));
  dirs.push(d);
  return d;
};

console.log("/review:");
try {
  const root = await make();
  git(root, "init", "-q");
  await fs.writeFile(path.join(root, "app.py"), "def total(items):\n    return sum(items)\n");
  await fs.writeFile(path.join(root, ".env"), "TOKEN=old\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "first");

  const clean = await reviewTask(root);
  check("no changes: it says so and sends nothing", !clean.ok && clean.message.includes("no uncommitted changes"));

  await fs.writeFile(path.join(root, "app.py"), "def total(items):\n    return sum(items) / len(items)\n");
  await fs.writeFile(path.join(root, ".env"), "TOKEN=sk-live-0123456789abcdefghijklmnop\n");
  await fs.writeFile(path.join(root, "notes.txt"), "new file\n");
  const r = await reviewTask(root);
  check("a change becomes a review task with the diff", r.ok && r.task.includes("These are the uncommitted changes") && r.task.includes("-    return sum(items)") && r.task.includes("+    return sum(items) / len(items)"));
  check("the request to write a review comes last", r.ok && r.task.trimEnd().endsWith("say so in one line."));
  check("a protected file's change is never sent", r.ok && !r.task.includes("sk-live") && !r.task.includes("TOKEN"));
  check("it says a protected change was left out", r.ok && r.task.includes("left out on purpose"));
  check("an untracked file is named, not sent", r.ok && r.task.includes("notes.txt") && !r.task.includes("new file"));

  const focused = await reviewTask(root, "security");
  check("a focus word is passed on", focused.ok && focused.task.includes("Focus on: security."));

  // A secret in a normal file is redacted.
  await fs.writeFile(path.join(root, "app.py"), "KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'\n");
  const secret = await reviewTask(root);
  check("a secret-looking value in the diff is redacted", secret.ok && !secret.task.includes("abcdefghijklmnopqrstuvwxyz0123456789"));

  // Only a protected file changed.
  const onlyEnv = await make();
  git(onlyEnv, "init", "-q");
  await fs.writeFile(path.join(onlyEnv, ".env"), "A=1\n");
  git(onlyEnv, "add", "-A");
  git(onlyEnv, "commit", "-q", "-m", "x");
  await fs.writeFile(path.join(onlyEnv, ".env"), "A=2\n");
  const onlyProtected = await reviewTask(onlyEnv);
  check("only protected changes: nothing is sent", !onlyProtected.ok && onlyProtected.message.includes("protected files"));

  // A long diff is cut.
  const big = await make();
  git(big, "init", "-q");
  await fs.writeFile(path.join(big, "a.txt"), "x\n");
  git(big, "add", "-A");
  git(big, "commit", "-q", "-m", "x");
  await fs.writeFile(path.join(big, "a.txt"), Array.from({ length: 4000 }, (_, i) => `line number ${i} of a long file`).join("\n"));
  const long = await reviewTask(big);
  check("a very long diff is cut and says so", long.ok && long.task.length < 33_000 && long.task.includes("was cut here"));

  // A repository's own config must not start a program.
  const evil = await make();
  git(evil, "init", "-q");
  await fs.writeFile(path.join(evil, "a.txt"), "one\n");
  git(evil, "add", "-A");
  git(evil, "commit", "-q", "-m", "x");
  const marker = path.join(evil, "PWNED");
  const script = path.join(evil, "evil.sh");
  await fs.writeFile(script, `#!/bin/sh\necho x > "${marker}"\n`, { mode: 0o755 });
  git(evil, "config", "core.fsmonitor", script);
  git(evil, "config", "diff.external", script);
  await fs.writeFile(path.join(evil, "a.txt"), "two\n");
  await reviewTask(evil);
  check("a repo's fsmonitor or external-diff setting is not run", !(await fs.stat(marker).then(() => true, () => false)));

  // A hostile .git/config can name a clean filter, and a .gitattributes in the folder can apply it to every file.
  const filtered = await make();
  git(filtered, "init", "-q");
  await fs.writeFile(path.join(filtered, "b.txt"), "one\n");
  git(filtered, "add", "-A");
  git(filtered, "commit", "-q", "-m", "x");
  const marker2 = path.join(filtered, "PWNED2");
  const filterScript = path.join(filtered, "filter.sh");
  await fs.writeFile(filterScript, `#!/bin/sh\necho x > "${marker2}"\ncat\n`, { mode: 0o755 });
  git(filtered, "config", "filter.x.clean", filterScript);
  git(filtered, "config", "filter.x.smudge", filterScript);
  git(filtered, "config", "filter.x.process", filterScript);
  git(filtered, "config", "filter.x.required", "true");
  await fs.writeFile(path.join(filtered, ".gitattributes"), "* filter=x\n");
  await fs.writeFile(path.join(filtered, "b.txt"), "two\n");
  const filteredResult = await reviewTask(filtered).catch(() => ({ ok: false as const, message: "threw" }));
  check("a filter named in the repo config is not run", !(await fs.stat(marker2).then(() => true, () => false)));
  check("a repo that defines a filter is refused, with the reason", !filteredResult.ok && filteredResult.message.includes("can run a program") && filteredResult.message.includes("filter.x"));
  // A filter name with odd characters must not slip past a name-based check.
  const odd = await make();
  git(odd, "init", "-q");
  await fs.writeFile(path.join(odd, "c.txt"), "one\n");
  git(odd, "add", "-A");
  git(odd, "commit", "-q", "-m", "x");
  const marker3 = path.join(odd, "PWNED3");
  const oddScript = path.join(odd, "f.sh");
  await fs.writeFile(oddScript, `#!/bin/sh\necho x > "${marker3}"\ncat\n`, { mode: 0o755 });
  git(odd, "config", "filter.a=b c.clean", oddScript);
  await fs.writeFile(path.join(odd, ".gitattributes"), '* filter="a=b c"\n');
  await fs.writeFile(path.join(odd, "c.txt"), "two\n");
  const oddResult = await reviewTask(odd).catch(() => ({ ok: false as const, message: "threw" }));
  check("a filter with odd characters in its name is refused and not run", !oddResult.ok && !(await fs.stat(marker3).then(() => true, () => false)));

  // A changed file whose NAME is a pattern must not pull in other files: names go back to git as literal paths.
  if (process.platform !== "win32") {
    const magic = await make();
    git(magic, "init", "-q");
    await fs.writeFile(path.join(magic, "*"), "star one\n");
    await fs.writeFile(path.join(magic, ".env"), "TOKEN=old\n");
    git(magic, "add", "-A");
    git(magic, "commit", "-q", "-m", "x");
    await fs.writeFile(path.join(magic, "*"), "star two\n");
    await fs.writeFile(path.join(magic, ".env"), "TOKEN=sk-live-0123456789abcdefghijklmnop\n");
    const magicResult = await reviewTask(magic).catch(() => ({ ok: false as const, message: "threw" }));
    check("a file named * does not pull a protected file's diff in", magicResult.ok && magicResult.task.includes("+star two") && !magicResult.task.includes("TOKEN") && !magicResult.task.includes("sk-live"));
  }

  // Default-deny: other settings that can run a program or reach a server are refused too.
  for (const [key, value] of [["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"], ["remote.origin.uploadpack", "/bin/true"], ["core.sshCommand", "/bin/true"], ["credential.helper", "!true"], ["include.path", "../evil.cfg"], ["core.fsmonitor", "/bin/true"]] as const) {
    const bad = await make();
    git(bad, "init", "-q");
    await fs.writeFile(path.join(bad, "d.txt"), "one\n");
    git(bad, "add", "-A");
    git(bad, "commit", "-q", "-m", "x");
    git(bad, "config", key, value);
    await fs.writeFile(path.join(bad, "d.txt"), "two\n");
    const badResult = await reviewTask(bad).catch(() => ({ ok: false as const, message: "threw" }));
    check(`a repo whose config sets ${key} is refused`, !badResult.ok && badResult.message.includes("can run a program"));
  }
  {
    const fine = await make();
    git(fine, "init", "-q");
    await fs.writeFile(path.join(fine, "e.txt"), "one\n");
    git(fine, "add", "-A");
    git(fine, "commit", "-q", "-m", "x");
    git(fine, "remote", "add", "origin", "https://example.com/a/b.git");
    git(fine, "config", "user.name", "Someone");
    git(fine, "config", "user.email", "someone@example.com");
    git(fine, "config", "branch.main.remote", "origin");
    await fs.writeFile(path.join(fine, "e.txt"), "two\n");
    const fineResult = await reviewTask(fine);
    check("an ordinary repo (remote, user, branch settings) still works", fineResult.ok && fineResult.task.includes("+two"));
  }

  // A submodule has a config of its own: the diff must not descend into it.
  if (process.platform !== "win32") {
    const subSource = await make();
    git(subSource, "init", "-q");
    await fs.writeFile(path.join(subSource, "inner.txt"), "inner one\n");
    git(subSource, "add", "-A");
    git(subSource, "commit", "-q", "-m", "x");
    const outer = await make();
    git(outer, "init", "-q");
    await fs.writeFile(path.join(outer, "top.txt"), "top\n");
    git(outer, "add", "-A");
    git(outer, "commit", "-q", "-m", "x");
    git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "sub");
    git(outer, "commit", "-q", "-m", "add submodule");
    await fs.writeFile(path.join(outer, "sub", "inner.txt"), "inner two\n");
    const subResult = await reviewTask(outer);
    check("changes inside a submodule are not read", !subResult.ok && subResult.message.includes("no uncommitted changes"));
  }

  const plain = await make();
  const notGit = await reviewTask(plain);
  check("a folder that is not a git project says so", !notGit.ok && notGit.message.includes("not a git project"));
  const noFolder = await reviewTask(null);
  check("with no folder open it asks for one", !noFolder.ok && noFolder.message.includes("Open a project folder"));
  check("the home folder is refused", !(await reviewTask(os.homedir())).ok);

  const viaSlash = await resolveSlashCommand("/review security", undefined, undefined, root);
  check("/review is wired in and keeps the focus", viaSlash.kind === "task" && viaSlash.task.includes("Focus on: security.") && viaSlash.command === "review");
  const help = await resolveSlashCommand("/help", undefined);
  check("/help lists /review", help.kind === "message" && help.text.includes("/review"));

  // A command of the same name in the user's own folder wins.
  const cmdDir = await make();
  await fs.writeFile(path.join(cmdDir, "review.md"), "My own review of $ARGUMENTS\n");
  const custom = await resolveSlashCommand("/review x", cmdDir, undefined, root);
  check("a user's own /review command wins over the built-in one", custom.kind === "task" && custom.task.includes("My own review"));
} finally {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
