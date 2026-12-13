import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import { worktreeCommand } from "../../worktreeCommand.js";
import { resolveSlashCommand } from "../../slashCommands.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-wt-"));
const exists = (p: string) => fs.access(p).then(() => true, () => false);

console.log("/worktree:");
try {
  check("no folder: it says to open one", (await worktreeCommand("x", null)).includes("Open a project folder"));

  const repo = path.join(base, "proj");
  await fs.mkdir(repo);
  check("not a git project: a plain message, not a crash", (await worktreeCommand("one", repo)).includes("Could not run git"));

  git(repo, "init", "-q");
  check("no commit yet: it says so", (await worktreeCommand("one", repo)).includes("no commit yet"));
  await fs.writeFile(path.join(repo, "a.txt"), "x\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");

  for (const bad of ["Bad Name", "../x", "a b", "-x", "UPPER", "x".repeat(41), "a;b"]) {
    check(`the name ${JSON.stringify(bad.slice(0, 12))} is refused`, (await worktreeCommand(bad, repo)).includes("not a usable name"));
  }
  check("nothing was made by the refused names", !(await exists(path.join(base, "proj-Bad Name"))) && !(await exists(path.join(base, "x"))));

  // A post-checkout hook in the repository must not run for the new folder.
  const marker = path.join(base, "hook-ran");
  const hook = path.join(repo, ".git", "hooks", "post-checkout");
  await fs.writeFile(hook, `#!/bin/sh\ntouch "${marker.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
  const made = await worktreeCommand("feature-one", repo);
  const folder = path.join(base, "proj-feature-one");
  check("it makes a sibling folder on a new branch wt/feature-one", made.includes("wt/feature-one") && (await exists(path.join(folder, "a.txt"))) && git(folder, "rev-parse", "--abbrev-ref", "HEAD").trim() === "wt/feature-one");
  check("the message says how to open it, merge it and remove it", made.includes("open that folder in a new tab") && made.includes("git merge wt/feature-one") && made.includes("git worktree remove"));
  check("the repository's own hook did not run", !(await exists(marker)));
  check("the main folder is untouched (same branch, no new commit)", git(repo, "log", "--oneline").trim().split("\n").length === 1);

  check("the same name again is refused (branch exists)", (await worktreeCommand("feature-one", repo)).includes("already exists"));
  await fs.mkdir(path.join(base, "proj-taken"));
  check("a folder that already exists is not overwritten", (await worktreeCommand("taken", repo)).includes("already exists"));

  const sub = path.join(repo, "sub");
  await fs.mkdir(sub);
  const fromSub = await worktreeCommand("from-sub", sub);
  check("from a subfolder it still makes the sibling of the project folder", fromSub.includes("wt/from-sub") && (await exists(path.join(base, "proj-from-sub", "a.txt"))));

  const listed = await worktreeCommand("", repo);
  check("with no name it lists the folders with their branches", listed.includes("wt/feature-one") && listed.includes("wt/from-sub") && listed.includes("proj"));

  const hostile = path.join(base, "hostile");
  await fs.mkdir(hostile);
  git(hostile, "init", "-q");
  await fs.writeFile(path.join(hostile, "a.txt"), "x\n");
  git(hostile, "add", "-A");
  git(hostile, "commit", "-q", "-m", "first");
  git(hostile, "config", "filter.x.clean", "touch /tmp/pwned-by-worktree-test");
  check("a repository config that can run a program is refused", (await worktreeCommand("one", hostile)).includes("/worktree does not run git here"));

  // A filter that your own (global) git config defines and the project's .gitattributes names must not run for the checkout.
  const gitAcceptsAttrSource = (() => {
    try {
      execFileSync("git", ["--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904", "rev-parse", "--git-dir"], { cwd: repo, stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  })();
  if (gitAcceptsAttrSource && process.platform !== "win32") {
    const smudgeMarker = path.join(base, "smudge-ran");
    const globalConfig = path.join(base, "global.gitconfig");
    await fs.writeFile(globalConfig, `[filter "evil"]\n\tsmudge = touch ${smudgeMarker}; cat\n\tclean = cat\n`);
    const attrRepo = path.join(base, "attr");
    await fs.mkdir(attrRepo);
    git(attrRepo, "init", "-q");
    await fs.writeFile(path.join(attrRepo, "a.txt"), "x\n");
    await fs.writeFile(path.join(attrRepo, ".gitattributes"), "a.txt filter=evil\n");
    git(attrRepo, "add", "-A");
    git(attrRepo, "commit", "-q", "-m", "first");
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      const out = await worktreeCommand("attr-one", attrRepo);
      check("it made the folder", out.includes("wt/attr-one") && (await exists(path.join(base, "attr-attr-one", "a.txt"))));
      check("a filter named in the project's .gitattributes did not run for the checkout", !(await exists(smudgeMarker)));
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    }
  }

  const viaSlash = await resolveSlashCommand("/worktree", undefined, undefined, repo);
  check("/worktree is wired to the slash command", viaSlash.kind === "message" && viaSlash.text.includes("Working folders"));
} catch (err) {
  failures++;
  console.error("  FAIL - crashed:", err);
}
await fs.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
