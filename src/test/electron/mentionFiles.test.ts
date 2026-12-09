import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { foldersOf, listMentionableFiles, resolveMentions, MAX_FOLDER_ENTRIES, isTooBroadForMentions, MAX_MENTIONS, MAX_MENTION_CHARS } from "../../electron/mentionFiles.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

async function write(root: string, rel: string, data: string | Buffer): Promise<void> {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-mentions-"));
const root = path.join(base, "project");
const outside = path.join(base, "outside");
await fs.mkdir(root, { recursive: true });
await fs.mkdir(outside, { recursive: true });
await write(root, "src/agent.ts", "export const a = 1;\n");
await write(root, "src/tools/readFile.ts", "export const r = 2;\n");
await write(root, "README.md", "# hello\n");
await write(root, "node_modules/dep/index.js", "x");
await write(root, ".git/config", "[core]");
await write(root, ".env", "SECRET=1");
await write(root, "config/.env.local", "SECRET=2");
await write(root, "keys/server.pem", "pem");
await write(root, ".ssh/id_rsa", "rsa");
await write(root, "image.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
await write(root, "tool.exe", "MZ");
await write(root, "blob.bin", Buffer.from([0, 1, 2, 3, 0, 0]));
await write(root, "config.js", "const OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789;\nexport default 1;\n");
await write(root, "big.txt", "line\n".repeat(MAX_MENTION_CHARS));
await write(outside, "secret.txt", "top secret");
await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
await fs.symlink(outside, path.join(root, "linkdir"));

console.log("listMentionableFiles:");
{
  const files = await listMentionableFiles(root);
  check("lists a normal file", files.includes("src/agent.ts"));
  check("lists a nested file", files.includes("src/tools/readFile.ts"));
  check("uses forward slashes", files.every((f) => !f.includes("\\")));
  check("skips node_modules", !files.some((f) => f.startsWith("node_modules/")));
  check("skips .git", !files.some((f) => f.startsWith(".git/")));
  check("skips .env", !files.includes(".env"));
  check("skips .env.local in a folder", !files.includes("config/.env.local"));
  check("skips a .pem file", !files.includes("keys/server.pem"));
  check("skips the .ssh folder", !files.some((f) => f.startsWith(".ssh/")));
  check("skips an image file (a mention sends text only)", !files.includes("image.png"));
  check("skips a binary file by its extension", !files.includes("tool.exe"));
  check("skips a symlink to a file", !files.includes("link.txt"));
  check("does not go into a symlinked folder", !files.some((f) => f.startsWith("linkdir/")));
  const capped = await listMentionableFiles(root, { maxFiles: 2 });
  check("the file cap is respected", capped.length === 2);
  check("a missing folder gives an empty list", (await listMentionableFiles(path.join(base, "nope"))).length === 0);
}

console.log("resolveMentions:");
{
  const r = await resolveMentions(root, "look at @src/agent.ts and @README.md");
  check("reads two mentioned files", r.attachments.length === 2);
  check("the attachment is named by its path", r.attachments[0]?.name === "src/agent.ts");
  check("the attachment holds the file text", r.attachments[0]?.content === "export const a = 1;\n");
  check("nothing was skipped", r.skipped.length === 0);
}
{
  const r = await resolveMentions(root, "@.env and @config/.env.local and @keys/server.pem and @.ssh/id_rsa and @.git/config");
  check("protected files are never read", r.attachments.length === 0);
  check("each protected file is reported as skipped", r.skipped.length === 5);
  check("the skip reason names the protection", r.skipped.every((s) => /protected/i.test(s.reason)));
}
{
  const r = await resolveMentions(root, "@../outside/secret.txt");
  check("a path out of the workspace is refused", r.attachments.length === 0 && r.skipped.length === 1);
}
{
  const r = await resolveMentions(root, "@link.txt and @linkdir/secret.txt");
  check("a symlink out of the workspace is refused", r.attachments.length === 0 && r.skipped.length === 2);
  check("the symlink target's text is not in any result", !JSON.stringify(r).includes("top secret"));
}
{
  const abs = path.join(outside, "secret.txt");
  const r = await resolveMentions(root, `@${abs}`);
  check("an absolute path out of the workspace is refused", r.attachments.length === 0 && r.skipped.length === 1);
}
{
  const r = await resolveMentions(root, "@missing.ts");
  check("a file that does not exist is not attached", r.attachments.length === 0);
  check("a file that does not exist is not reported (it may be text such as @types/node)", r.skipped.length === 0);
}
{
  const r = await resolveMentions(root, "@image.png and @blob.bin");
  check("an image and a binary file are skipped", r.attachments.length === 0 && r.skipped.length === 2);
}
console.log("line ranges:");
{
  await write(root, "src/lines.ts", Array.from({ length: 20 }, (_, i) => `row ${i + 1}`).join("\n") + "\n");
  const r = await resolveMentions(root, "change @src/lines.ts:5-7 please");
  const a = r.attachments[0];
  check("a range attaches only those lines, numbered", r.attachments.length === 1 && a?.content === "5: row 5\n6: row 6\n7: row 7\n");
  check("the attachment name shows the range", a?.name === "src/lines.ts:5-7");
  check("nothing was skipped", r.skipped.length === 0);
  const one = await resolveMentions(root, "@src/lines.ts:3");
  check("one line works", one.attachments[0]?.content === "3: row 3\n");
  const past = await resolveMentions(root, "@src/lines.ts:15-60");
  check("an end past the file is cut to the last line", past.attachments[0]?.name === "src/lines.ts:15-20");
  const beyond = await resolveMentions(root, "@src/lines.ts:500-510");
  check("a start past the file is reported", beyond.attachments.length === 0 && /only \d+ lines/.test(beyond.skipped[0]?.reason ?? ""));
  const backwards = await resolveMentions(root, "@src/lines.ts:9-3 and @src/lines.ts:0-2");
  check("a backwards range and a range from 0 are refused", backwards.attachments.length === 0 && backwards.skipped.length === 2);
  const protectedRange = await resolveMentions(root, "@.env:1-1");
  check("a protected file is refused with a range too", protectedRange.attachments.length === 0 && protectedRange.skipped.length === 1);
  const outsideRange = await resolveMentions(root, `@${path.join(outside, "secret.txt")}:1-1`);
  check("a file outside the workspace is refused with a range too", outsideRange.attachments.length === 0 && outsideRange.skipped.length === 1);
  const big = await resolveMentions(root, "@src/lines.ts:1-401");
  check("a range over 400 lines is refused", big.attachments.length === 0 && big.skipped.length === 1);
  const folderRange = await resolveMentions(root, "@src:1-5");
  check("a range on a folder is not a file", folderRange.attachments.length === 0);
}
console.log("@codebase:");
{
  await write(root, "src/payments/retry.js", "// retry a failed payment\nconst MAX_ATTEMPTS = 4;\n");
  const r = await resolveMentions(root, "where do we retry a failed payment? @codebase");
  const a = r.attachments[0];
  check("@codebase gives one attachment named codebase search", r.attachments.length === 1 && a?.name === "codebase search");
  check("it holds the matching file and line numbers", !!a && a.content.includes("src/payments/retry.js (lines 1-") && a.content.includes("1: // retry a failed payment"));
  check("the question in it is the message without the mention", !!a && a.content.includes('"where do we retry a failed payment?"'));
  check("nothing was skipped", r.skipped.length === 0);
  const none = await resolveMentions(root, "zebra giraffe quokka @codebase");
  check("no match is reported, not attached", none.attachments.length === 0 && none.skipped.length === 1);
  const bare = await resolveMentions(root, "@codebase");
  check("@codebase alone asks for words to look for", bare.attachments.length === 0 && /write what to look for/.test(bare.skipped[0]?.reason ?? ""));
  const mixed = await resolveMentions(root, "how does retry work in @codebase and @README.md");
  check("it works next to a file mention", mixed.attachments.length === 2);
  await write(root, ".env.production", "hunter2hunter2 is the production password\n");
  const env = await resolveMentions(root, "hunter2hunter2 production password @codebase");
  check("a protected file is never in the results", !env.attachments.some((x) => x.content.includes("hunter2hunter2")));
}
console.log("folder mentions:");
{
  const r = await resolveMentions(root, "look in @src/");
  const a = r.attachments[0];
  check("a folder gives one attachment named with a trailing slash", r.attachments.length === 1 && a?.name === "src/");
  check("the listing names the files inside", !!a && a.content.includes("- src/agent.ts") && a.content.includes("- src/tools/readFile.ts"));
  check("the listing does not hold file contents", !!a && !a.content.includes("export const"));
  check("the listing does not name files outside the folder", !!a && !a.content.includes("README.md"));
  check("nothing was skipped", r.skipped.length === 0);
}
{
  const r = await resolveMentions(root, "@src");
  check("a folder without a trailing slash also works", r.attachments.length === 1 && r.attachments[0]?.name === "src/");
}
{
  const r = await resolveMentions(root, "@node_modules/ and @.ssh/ and @.git/");
  check("an ignored or protected folder is never listed", r.attachments.length === 0);
}
{
  await fs.symlink(outside, path.join(root, "outlink"));
  const r = await resolveMentions(root, "@outlink/");
  check("a link to a folder outside the workspace is not listed", r.attachments.length === 0 && r.skipped.length === 1);
  const abs = await resolveMentions(root, `@${outside}/`);
  check("an absolute folder outside the workspace is refused", abs.attachments.length === 0 && abs.skipped.length === 1);
}
{
  for (let i = 0; i < MAX_FOLDER_ENTRIES + 5; i++) await write(root, `many/f${String(i).padStart(4, "0")}.txt`, "x");
  const r = await resolveMentions(root, "@many/");
  const lines = (r.attachments[0]?.content ?? "").split("\n").filter((l) => l.startsWith("- "));
  check("a big folder listing is capped", lines.length === MAX_FOLDER_ENTRIES);
  check("the cap is reported", r.notes.length === 1);
}
{
  const folders = foldersOf(["a/b/c.ts", "a/d.ts", "e.ts"]);
  check("foldersOf lists each parent once, shallow first", JSON.stringify(folders) === JSON.stringify(["a/", "a/b/"]));
}
{
  const r = await resolveMentions(root, "@src/agent.ts", { alreadyAttached: [{ name: "agent.ts", content: "export const a = 1;\n" }] });
  check("a file that is already attached is not read twice", r.attachments.length === 0 && r.skipped.length === 0);
}
{
  const many = Array.from({ length: MAX_MENTIONS + 3 }, (_, i) => `@f${i}.txt`).join(" ");
  for (let i = 0; i < MAX_MENTIONS + 3; i++) await write(root, `f${i}.txt`, `file ${i}`);
  const r = await resolveMentions(root, many);
  check("only the first few mentions are read", r.attachments.length === MAX_MENTIONS);
  check("the rest are reported once, with their number", r.skipped.length === 1 && /3/.test(r.skipped[0]!.path));
}
{
  const r = await resolveMentions(root, "@config.js");
  check("a secret in a mentioned file is redacted, as read_file does", r.attachments.length === 1 && !r.attachments[0]!.content.includes("sk-abcdefghijklmnopqrstuvwxyz0123456789"));
  check("the rest of the file is kept", r.attachments[0]?.content.includes("export default 1;") === true);
}
{
  const r = await resolveMentions(root, "@big.txt");
  check("a very large file is cut to the mention limit", r.attachments.length === 1 && r.attachments[0]!.content.length <= MAX_MENTION_CHARS + 100);
  check("the cut is marked in the text", /truncated/.test(r.attachments[0]?.content.slice(-60) ?? ""));
  check("the person is told the file was cut", r.skipped.length === 0 && r.notes.length === 1 && /big\.txt/.test(r.notes[0]!));
}
{
  const flood = Array.from({ length: 5000 }, (_, i) => `@x${i}`).join(" ");
  const r = await resolveMentions(root, flood);
  check("thousands of mentions give one report line, not thousands", r.skipped.length <= 1);
}
{
  const r = await resolveMentions(root, "no mentions here, just me@example.com");
  check("a message with no mention reads nothing", r.attachments.length === 0 && r.skipped.length === 0);
}

console.log("isTooBroadForMentions:");
{
  check("the home folder is too broad", isTooBroadForMentions("/home/u", "/home/u"));
  check("a folder that holds the home folder is too broad", isTooBroadForMentions("/home", "/home/u"));
  check("the file system root is too broad", isTooBroadForMentions("/", "/home/u"));
  check("a project inside the home folder is fine", !isTooBroadForMentions("/home/u/project", "/home/u"));
  check("a sibling folder with a similar name is fine", !isTooBroadForMentions("/home/u2", "/home/u"));
}

console.log("a file that is picked and also mentioned:");
{
  const content = "export const a = 1;\n";
  const same = await resolveMentions(root, "@src/agent.ts", { alreadyAttached: [{ name: "agent.ts", content }] });
  check("the same file, by name and text, is not sent twice", same.attachments.length === 0);
  const other = await resolveMentions(root, "@src/agent.ts", { alreadyAttached: [{ name: "agent.ts", content: "a different file with the same name" }] });
  check("a different file with the same name is still sent", other.attachments.length === 1);
}

console.log("listMentionableFiles in a git folder:");
{
  const repo = path.join(base, "repo");
  await fs.mkdir(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", ".");
  await write(repo, ".gitignore", "ignored/\n");
  await write(repo, "src/keep.ts", "x");
  await write(repo, "ignored/skip.ts", "x");
  await write(repo, "untracked.ts", "x");
  await write(repo, "gone.ts", "x");
  await write(repo, ".env", "SECRET=1");
  await write(repo, "clip.mp4", "x");
  await write(repo, "deep/a/b/c/d.ts", "x");
  git("add", "src/keep.ts", "gone.ts", ".gitignore");
  await fs.rm(path.join(repo, "gone.ts"));
  // A repository whose own config names a program to run: plain "git ls-files" runs it.
  const hook = path.join(base, "fsmonitor-hook.sh");
  const marker = path.join(base, "FSMONITOR_RAN");
  if (process.platform !== "win32") {
    await fs.writeFile(hook, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
    git("config", "core.fsmonitor", hook);
  }
  const files = await listMentionableFiles(repo);
  check("a tracked file is listed", files.includes("src/keep.ts"));
  check("an untracked file that is not ignored is listed", files.includes("untracked.ts"));
  check("a file that .gitignore names is not listed", !files.some((f) => f.startsWith("ignored/")));
  check("a tracked file that was deleted is not listed", !files.includes("gone.ts"));
  check("a protected file is not listed", !files.includes(".env"));
  check("a video file is not listed", !files.includes("clip.mp4"));
  check("shallow files come before deep ones", files.indexOf("untracked.ts") < files.indexOf("deep/a/b/c/d.ts"));
  if (process.platform !== "win32") {
    check("a program named in the repository's own config is not run", !(await fs.stat(marker).then(() => true, () => false)));
  }
}

await fs.rm(base, { recursive: true, force: true });
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
