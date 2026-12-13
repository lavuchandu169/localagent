import { readChanges, type ReviewResult } from "./reviewCommand.js";

/**
 * /commit: the app reads the uncommitted changes safely (the same way /review does) and asks the model to
 * write a commit message and commit exactly the files listed. The commit itself is two ordinary run_command
 * calls, so the permission prompt and any hooks you set apply as for any command. Protected files (.env,
 * keys) are never listed, so they are never added. The model is told not to push.
 */

const MAX_COMMIT_FILES = 40;

/** A file name made safe for a shell command line: single quotes, with any single quote inside closed and escaped. */
export function shellQuote(name: string): string {
  return `'${name.replace(/'/g, `'\\''`)}'`;
}

export async function commitTask(workspaceRoot: string | null, hint = ""): Promise<ReviewResult> {
  const changes = await readChanges(workspaceRoot, "commit");
  if (!changes.ok) return changes;
  const files = [...new Set([...changes.changed, ...changes.added])];
  // The model types these names into a shell command, and the quoting differs between sh and cmd.exe.
  // So only plain names are accepted (letters, digits and . _ / @ + = , -; a space only off Windows).
  const plain = process.platform === "win32" ? /^[\p{L}\p{N}._/@+=,-]+$/u : /^[\p{L}\p{N}._/@+=, -]+$/u;
  if (files.some((f) => !plain.test(f))) return { ok: false, message: "A changed file has an unusual name (a quote, a symbol or a line break), so /commit does not run. Commit with git yourself." };
  if (files.length > MAX_COMMIT_FILES) return { ok: false, message: `${files.length} files changed, more than the ${MAX_COMMIT_FILES} that /commit handles at once. Commit them in smaller groups with git.` };
  const add = `git add -- ${files.map(shellQuote).join(" ")}`;
  const task = [
    "These are the uncommitted changes in the project:",
    "",
    "```diff",
    changes.diff.trimEnd(),
    "```",
    changes.cut,
    changes.notes.join("\n"),
    "",
    `Write a commit message for these changes: a first line of at most 70 characters in the imperative ("Add ...", "Fix ..."), then if needed a blank line and a short body that says why.${hint ? ` Hint from the user: ${hint}.` : ""}`,
    "Then commit with two run_command calls, one after the other:",
    `1. ${add}`,
    '2. git commit -m "<your message>"',
    "Add only those files. Do not run git push. After the commit, say the first line of the message.",
  ].filter((part, i, all) => part !== "" || (i > 0 && all[i - 1] !== "")).join("\n");
  return { ok: true, task };
}
