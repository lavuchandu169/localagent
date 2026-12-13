import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isProtectedPath, redactSecrets } from "./protected.js";
import { isTooBroadForMentions } from "./workspaceFiles.js";

const run = promisify(execFile);

/**
 * /review: asks the model to review the uncommitted changes. The app runs git and puts the diff
 * in the task, so a small model never has to find or run a command. Git runs with no shell, the
 * features that let a repository's own config start a program are switched off, protected files
 * (.env, keys) are left out of the diff (names are passed back to git as literal paths, so a file called "*" cannot match more), and secret-looking text in it is redacted.
 */

const MAX_DIFF_CHARS = 30_000;
const MAX_FILES = 200;
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "diff.external=", "--no-optional-locks", "--literal-pathspecs"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function git(root: string, args: string[], flags: string[] = []): Promise<string> {
  const { stdout } = await run("git", [...GIT_SAFE, ...flags, ...args], { cwd: root, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } });
  return stdout;
}

/**
 * Flags that stop a repository from running its own programs during a diff. A diff of the working
 * tree runs a file's "clean" filter when .gitattributes names one and the config defines it (git-lfs
 * does this). A folder that came with a hostile .git/config, such as an unpacked archive, could name
 * any program. So every filter the config defines is replaced with `cat` (no process filter, not
 * required), and the working tree's .gitattributes and any attributes file are ignored.
 */
async function noProgramFlags(root: string): Promise<string[]> {
  const flags = ["-c", "core.attributesFile="];
  const names = new Set<string>();
  try {
    for (const line of (await git(root, ["config", "--get-regexp", "^filter\\."])).split("\n")) {
      const key = line.split(/\s/, 1)[0] ?? "";
      const match = /^filter\.(.+)\.(?:clean|smudge|process|required)$/.exec(key);
      if (match) names.add(match[1]!);
    }
  } catch {
    // Exit 1 means no filter is defined: nothing to neutralise.
  }
  for (const name of names) flags.push("-c", `filter.${name}.clean=cat`, "-c", `filter.${name}.smudge=cat`, "-c", `filter.${name}.process=`, "-c", `filter.${name}.required=false`);
  return flags;
}

export type ReviewResult = { ok: true; task: string } | { ok: false; message: string };

/** The review task for the folder's uncommitted changes, or a message that says why there is none. */
export async function reviewTask(workspaceRoot: string | null, focus = ""): Promise<ReviewResult> {
  if (!workspaceRoot) return { ok: false, message: "Open a project folder first (top of the composer), then type /review." };
  if (isTooBroadForMentions(workspaceRoot)) return { ok: false, message: "This folder is too broad (it is your home folder or holds it). Choose a project folder first." };
  try {
    await git(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return { ok: false, message: "This folder is not a git project, so there are no changes to review. Run git init and commit once, then make a change." };
  }
  try {
    let flags = await noProgramFlags(workspaceRoot);
    // Git 2.40 or later can ignore the working tree's .gitattributes entirely; an older git keeps the rules above.
    if (await git(workspaceRoot, ["rev-parse", "--git-dir"], ["--attr-source=" + EMPTY_TREE]).then(() => true, () => false)) flags = [...flags, "--attr-source=" + EMPTY_TREE];
    // Changed files against the last commit; in a project with no commit yet, against an empty tree.
    const base = await git(workspaceRoot, ["rev-parse", "--verify", "HEAD"]).then(() => "HEAD", () => EMPTY_TREE);
    const names = (await git(workspaceRoot, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", base, "--"], flags)).split("\0").filter(Boolean);
    const untracked = (await git(workspaceRoot, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
    const allowed = names.filter((n) => !isProtectedPath(n));
    const hidden = names.length - allowed.length;
    if (allowed.length === 0 && untracked.filter((n) => !isProtectedPath(n)).length === 0) {
      return { ok: false, message: hidden > 0 ? "The only changes are in protected files (such as .env or keys), which are never sent to the model." : "There are no uncommitted changes to review." };
    }
    const shownNames = allowed.slice(0, MAX_FILES);
    let diff = shownNames.length > 0 ? await git(workspaceRoot, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=3", base, "--", ...shownNames], flags) : "";
    diff = redactSecrets(diff);
    let cut = "";
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS);
      cut = "\n(The diff is longer than this. It was cut here. Review what is shown and say that the rest was not shown.)";
    }
    const newFiles = untracked.filter((n) => !isProtectedPath(n)).slice(0, 30);
    const notes: string[] = [];
    if (allowed.length > MAX_FILES) notes.push(`${allowed.length - MAX_FILES} more changed files are not shown.`);
    if (hidden > 0) notes.push(`${hidden} changed protected file(s) are left out on purpose.`);
    if (newFiles.length > 0) notes.push(`New files that git does not track yet (not shown): ${newFiles.join(", ")}`);
    // The changes come first and the request last: a small model follows the end of a long message best,
    // and it answers a plain "write a review" better than a list of things not to do. Files are protected by PLAN mode, not by this text.
    const task = [
      "These are the uncommitted changes in the project:",
      "",
      "```diff",
      diff.trimEnd(),
      "```",
      cut,
      notes.join("\n"),
      "",
      `Write a code review of these changes as plain text.${focus ? ` Focus on: ${focus}.` : ""} List each problem with the file, what is wrong and a fix. Look for bugs, missing error handling and security problems. If you find nothing wrong, say so in one line.`,
    ].filter((part, i, all) => part !== "" || (i > 0 && all[i - 1] !== "")).join("\n");
    return { ok: true, task };
  } catch (err) {
    // A git that fails (a broken repository, a hostile config it refuses) is reported, never thrown.
    const first = (err instanceof Error ? err.message : String(err)).split("\n").find((l) => l.trim()) ?? "git failed";
    return { ok: false, message: `Could not read the changes with git: ${first.slice(0, 200)}` };
  }
}
