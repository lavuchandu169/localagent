import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { resolveSlashCommand } from "../../slashCommands.js";
import { loadMemory } from "../../memory.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-memslash-"));
const root = path.join(dir, "proj");
const mem = { dir: path.join(dir, "memory"), workspaceRoot: root };
const text = async (input: string, memory: typeof mem | null = mem) => {
  const r = await resolveSlashCommand(input, undefined, memory ?? undefined);
  return r.kind === "message" ? r.text : `(${r.kind})`;
};

console.log("/memory, /remember, /forget:");
check("/memory on an empty store says nothing is saved", /nothing is saved/i.test(await text("/memory")));
check("/remember saves a project note", /saved/i.test(await text("/remember the test command is pnpm test")));
check("the project note is on disk", (await loadMemory(mem.dir, root)).project[0] === "the test command is pnpm test");
check("/remember --user saves a note about the user", /saved/i.test(await text("/remember --user answer in short sentences")));
check("the user note is on disk", (await loadMemory(mem.dir, root)).user[0] === "answer in short sentences");
const listing = await text("/memory");
check("/memory lists both notes with numbers", listing.includes("1. answer in short sentences") && listing.includes("2. the test command is pnpm test"));
check("/remember with no text explains itself", /type \/remember/i.test(await text("/remember")));
check("/remember refuses a secret", /secret/i.test(await text("/remember my token is sk-abcdefghijklmnopqrstuvwxyz0123456789")));
check("/forget with no number explains itself", /number/i.test(await text("/forget")));
check("/forget with a bad number is refused", /no note 9/i.test(await text("/forget 9")));
check("/forget 1 removes the first note", /removed/i.test(await text("/forget 1")) && (await loadMemory(mem.dir, root)).user.length === 0);
check("the project note is still there", (await loadMemory(mem.dir, root)).project.length === 1);
check("without a memory folder the commands say memory is off", /not available/i.test(await text("/memory", null)));
check("/help lists the memory commands", (await text("/help")).includes("/remember"));

await fs.rm(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
