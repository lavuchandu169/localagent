import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { EMPTY_TREE, git, unsafeRepoConfigKey } from "./reviewCommand.js";
import { isTooBroadForMentions } from "./workspaceFiles.js";

/**
 * /worktree: a second working folder of the same project, on its own branch, so a second task can run in another tab
 * while the first one is still going. `/worktree name` makes it; `/worktree` lists them. The app does not merge or delete
 * anything for you: it prints the commands. Git runs as in /review (no shell, no config that starts a program), and the
 * repository's own hooks are switched off for the checkout.
 */

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const USAGE = "Use /worktree <name> to make a second working folder on its own branch (name: lowercase letters, digits and dashes), or /worktree to list them.";

export async function worktreeCommand(args: string, workspaceRoot: string | null): Promise<string> {
  if (!workspaceRoot) return "Open a project folder first (top of the composer), then type /worktree.";
  if (isTooBroadForMentions(workspaceRoot)) return "This folder is too broad (it is your home folder or holds it). Choose a project folder first.";
  const name = args.trim();
  if (name && !NAME.test(name)) return `"${name.slice(0, 40)}" is not a usable name. ${USAGE}`;
  try {
    const top = path.resolve((await git(workspaceRoot, ["rev-parse", "--show-toplevel"])).trim());
    const unsafe = await unsafeRepoConfigKey(top);
    if (unsafe) return `This repository's own git config has a setting that can run a program or contact a server (${unsafe}), so /worktree does not run git here. Use git yourself, or remove that setting from .git/config.`;
    if (!name) return await listWorktrees(top);

    if (!(await git(top, ["rev-parse", "--verify", "HEAD"]).then(() => true, () => false))) return "This project has no commit yet. Commit once, then make a worktree.";
    const branch = `wt/${name}`;
    if (await git(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false)) return `The branch ${branch} already exists. Choose another name, or open its folder if it has one (type /worktree to list them).`;
    const target = path.join(path.dirname(top), `${path.basename(top)}-${name}`);
    if (await fs.access(target).then(() => true, () => false)) return `The folder ${target} already exists. Choose another name.`;
    // No hooks for this checkout: a post-checkout hook is a program, and the folder is new.
    // The checkout must not use the project's own .gitattributes either: it can name a filter (such as a smudge filter that a
    // global git-lfs setup defines), and a filter is a program. Git 2.40 or later can ignore the working tree's attributes.
    let flags = ["-c", "core.attributesFile="];
    if (await git(top, ["rev-parse", "--git-dir"], ["--attr-source=" + EMPTY_TREE]).then(() => true, () => false)) flags = [...flags, "--attr-source=" + EMPTY_TREE];
    await git(top, ["-c", `core.hooksPath=${os.devNull}`, "worktree", "add", "-b", branch, target], flags);
    return [
      `Made a second working folder on a new branch ${branch}:`,
      target,
      "",
      "To work there at the same time: open that folder in a new tab (the folder button at the top of the composer). Each tab has its own task and its own undo.",
      "When you are done, in the main folder: git merge " + branch,
      "Then remove it: git worktree remove " + JSON.stringify(target) + " and git branch -d " + branch,
    ].join("\n");
  } catch (err) {
    const first = (err instanceof Error ? err.message : String(err)).split("\n").find((l) => l.trim() && !l.startsWith("Command failed")) ?? "git failed";
    return `Could not run git here: ${first.slice(0, 200)}`;
  }
}

async function listWorktrees(top: string): Promise<string> {
  const out = await git(top, ["worktree", "list", "--porcelain"]);
  const blocks = out.split(/\r?\n\r?\n/).map((b) => b.trim()).filter(Boolean);
  const lines = blocks.map((block) => {
    const where = /^worktree (.+)$/m.exec(block)?.[1] ?? "?";
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? (block.includes("detached") ? "(detached)" : "(none)");
    return `- ${where}  [${branch}]`;
  });
  return lines.length > 1 ? `Working folders of this project:\n${lines.join("\n")}\n\n${USAGE}` : `This project has one working folder.\n\n${USAGE}`;
}
