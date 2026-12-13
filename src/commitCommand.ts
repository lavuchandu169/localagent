import { readChanges } from "./reviewCommand.js";

export type CommitResult = { ok: true; task: string; /** The files to add, all plain names. */ files: string[]; /** The same changes, asking only for the message (for a model that cannot run the commands itself). */ messageTask: string } | { ok: false; message: string };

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

export async function commitTask(workspaceRoot: string | null, hint = ""): Promise<CommitResult> {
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
  const messageTask = [
    "These are the uncommitted changes in the project:",
    "",
    "```diff",
    changes.diff.trimEnd(),
    "```",
    changes.cut,
    "",
    `Write a commit message for these changes: a first line of at most 70 characters in the imperative ("Add ...", "Fix ..."), then if needed a blank line and a short body that says why.${hint ? ` Hint from the user: ${hint}.` : ""} Reply with the message only, as plain text, with no code block.`,
  ].filter((part, i, all) => part !== "" || (i > 0 && all[i - 1] !== "")).join("\n");
  return { ok: true, task, files, messageTask };
}

const MAX_BODY_LINES = 6;

/**
 * Makes the model's reply safe to put inside double quotes on a command line, in sh and in cmd.exe alike:
 * only letters, digits, spaces and a few marks are kept, anything else becomes a space. Returns the lines
 * of the message (the first line is the subject), or null when nothing usable is left.
 */
export function sanitizeCommitMessage(raw: string): string[] | null {
  const lines = raw
    .replace(/```[a-z]*/gi, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/[^\p{L}\p{N} .,:;()/_'+=#@-]/gu, " ").replace(/\s+/g, " ").trim())
    .filter((l, i, all) => l !== "" || i < all.length);
  const nonEmpty = lines.filter((l) => l !== "");
  if (nonEmpty.length === 0) return null;
  const subject = nonEmpty[0]!.slice(0, 70).trim();
  const body = nonEmpty.slice(1, 1 + MAX_BODY_LINES).map((l) => l.slice(0, 200));
  return subject ? [subject, ...body] : null;
}

/** The two commands that stage exactly these files and commit them with this message. The file names were checked by commitTask. */
export function commitCommands(files: string[], messageLines: string[]): [string, string] {
  return [`git add -- ${files.map(shellQuote).join(" ")}`, `git commit ${messageLines.map((l) => `-m "${l}"`).join(" ")}`];
}

/** A plain message for when the model gave nothing usable: it names the files, and says nothing about why. */
export function fallbackCommitMessage(files: string[]): string[] {
  const names = files.slice(0, 3).map((f) => f.split("/").pop() ?? f);
  const subject = files.length <= 3 ? `Update ${names.join(", ")}` : `Update ${files.length} files`;
  return [subject.slice(0, 70)];
}
