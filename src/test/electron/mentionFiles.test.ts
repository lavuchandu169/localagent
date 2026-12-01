import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { listMentionableFiles, resolveMentions, MAX_MENTIONS, MAX_MENTION_CHARS } from "../../electron/mentionFiles.js";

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
  const r = await resolveMentions(root, "@src and @image.png and @blob.bin");
  check("a folder, an image, and a binary file are skipped", r.attachments.length === 0 && r.skipped.length === 3);
}
{
  const r = await resolveMentions(root, "@src/agent.ts", { alreadyAttached: ["src/agent.ts"] });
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

await fs.rm(base, { recursive: true, force: true });
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
