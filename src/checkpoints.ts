import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

/**
 * Git rewrites line endings when core.autocrlf is on, which it is by default on Windows. A checkpoint
 * must give a file back byte for byte, so these calls switch the conversion off: otherwise a file that
 * had LF endings comes back with CRLF (found by running the tests on Windows).
 */
const NO_LINE_ENDING_CONVERSION = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"];

/**
 * A repository's own config can set core.fsmonitor to a program, and git runs it during ordinary
 * commands such as status. A cloned repo must not get to run a program just because a checkpoint was
 * taken, so every checkpoint git call switches it off (the same fix as the @-mention file list).
 */
const NO_REPO_PROGRAMS = ["-c", "core.fsmonitor=false"];

async function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", [...NO_REPO_PROGRAMS, ...NO_LINE_ENDING_CONVERSION, ...args], { cwd, env });
  return stdout;
}

export async function isGitRepo(workspaceRoot: string): Promise<boolean> {
  try {
    const out = await runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
    return out.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Snapshots the ENTIRE current working-tree state (tracked and untracked
 * files, respecting .gitignore) into a real git commit object — done
 * entirely through a scratch index file (GIT_INDEX_FILE) so it never
 * touches the user's actual index, working tree, HEAD, or any branch/ref.
 * Completely invisible to their normal git workflow: no stash entry, no
 * commit on their current branch, nothing `git status` would ever show.
 *
 * Returns the checkpoint commit's hash, or null if this isn't a git repo,
 * has no commits yet (nothing to parent a checkpoint commit on), or
 * anything about the snapshot fails for any other reason — checkpoints
 * degrade to "unavailable" in every failure case rather than ever risking
 * a bad revert target being offered.
 */
export async function createCheckpoint(workspaceRoot: string): Promise<string | null> {
  if (!(await isGitRepo(workspaceRoot))) return null;

  let head: string;
  try {
    head = (await runGit(workspaceRoot, ["rev-parse", "HEAD"])).trim();
    if (!head) return null;
  } catch {
    return null; // no commits yet
  }

  // Functional-correctness audit finding (agent core High #1): mkdtemp
  // itself must be inside the same net as every other failure mode below
  // (a read-only/quota-exhausted TMPDIR is a realistic sandboxed/
  // containerized-environment failure) — this function's own contract is
  // "never throws, always degrades to null," and a caller (agent.ts)
  // relies on that to let a task proceed without a checkpoint rather than
  // aborting outright.
  let scratchDir: string;
  try {
    scratchDir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-checkpoint-"));
  } catch {
    return null;
  }
  const scratchIndex = path.join(scratchDir, "index");
  try {
    const env = { ...process.env, GIT_INDEX_FILE: scratchIndex };
    // Seed the scratch index from HEAD (the tracked-file baseline), then
    // stage the real working tree on top of it in that SAME scratch index —
    // captures every current change, including untracked files, excluding
    // whatever .gitignore excludes. The real index is never touched.
    await runGit(workspaceRoot, ["read-tree", head], env);
    await runGit(workspaceRoot, ["add", "-A"], env);
    const treeHash = (await runGit(workspaceRoot, ["write-tree"], env)).trim();
    const commitHash = (await runGit(workspaceRoot, ["commit-tree", treeHash, "-p", head, "-m", "localagent checkpoint"], env)).trim();
    return commitHash || null;
  } catch {
    return null;
  } finally {
    await fs.rm(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Restores the workspace to exactly the state createCheckpoint captured:
 * every file that existed then gets its checkpoint content back (even if
 * the task went on to delete it), and every file that didn't exist then —
 * created by the task since — is deleted. Getting that second half wrong
 * would silently leave junk files behind, so it's computed explicitly via
 * git's own file listing (which respects .gitignore) rather than a manual
 * filesystem walk that could disagree with what was actually snapshotted.
 */
export async function revertToCheckpoint(workspaceRoot: string, checkpointHash: string): Promise<void> {
  const checkpointFiles = new Set(
    (await runGit(workspaceRoot, ["ls-tree", "-r", "--name-only", checkpointHash])).split("\n").filter(Boolean)
  );
  const currentFiles = (await runGit(workspaceRoot, ["ls-files", "-c", "-o", "--exclude-standard"])).split("\n").filter(Boolean);
  const createdSinceCheckpoint = currentFiles.filter((f) => !checkpointFiles.has(f));

  await runGit(workspaceRoot, ["checkout", checkpointHash, "--", "."]);
  for (const relPath of createdSinceCheckpoint) {
    await fs.rm(path.join(workspaceRoot, relPath), { force: true });
  }
}
