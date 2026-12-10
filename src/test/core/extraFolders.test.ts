import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { addExtraFolder, checkExtraFolder, listExtraFolders, MAX_EXTRA_FOLDERS, removeExtraFolder, withExtraFolders } from "../../extraFolders.js";
import { defaultToolRegistry } from "../../toolRegistry.js";
import { readFileTool } from "../../tools/readFile.js";
import { listDirectoryTool } from "../../tools/listDirectory.js";
import { grepTool } from "../../tools/grep.js";
import { resolveSlashCommand } from "../../slashCommands.js";
import type { ToolContext } from "../../types.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "localagent-folders-")));
try {
  const home = path.join(base, "home");
  const ws = path.join(home, "project");
  const notes = path.join(base, "notes");
  const outside = path.join(base, "outside");
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(path.join(home, ".ssh"), { recursive: true });
  await fs.mkdir(path.join(notes, "sub"), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(ws, "main.txt"), "workspace file\n");
  await fs.writeFile(path.join(notes, "todo.txt"), "buy milk\n");
  await fs.writeFile(path.join(notes, "sub", "deep.txt"), "deep milk\n");
  await fs.writeFile(path.join(notes, ".env"), "SECRET=abc\n");
  await fs.writeFile(path.join(outside, "private.txt"), "private data\n");
  await fs.symlink(path.join(outside, "private.txt"), path.join(notes, "link.txt"));

  console.log("checkExtraFolder:");
  const c = (p: string) => checkExtraFolder(p, ws, home);
  check("a normal folder is accepted", (await c(notes)).ok);
  check("a relative path is refused", !(await c("notes")).ok);
  check("a missing folder is refused", !(await c(path.join(base, "nope"))).ok);
  check("a file is refused", !(await c(path.join(notes, "todo.txt"))).ok);
  check("the home folder is refused", !(await c(home)).ok);
  check("a folder that holds the home folder is refused", !(await c(base)).ok);
  check("the top of the drive is refused", !(await c(path.parse(base).root)).ok);
  check(".ssh in the home folder is refused", !(await c(path.join(home, ".ssh"))).ok);
  check("a folder inside the workspace is refused", !(await c(ws)).ok);
  check("an empty path is refused", !(await c("  ")).ok);

  console.log("\nthe stored list:");
  const file = path.join(base, "data", "extra-folders.json");
  check("a new workspace has no folders", (await listExtraFolders(file, ws)).length === 0);
  const added = await addExtraFolder(file, ws, notes);
  check("adding works", added.ok);
  check("the folder is listed", (await listExtraFolders(file, ws)).join() === notes);
  check("another workspace has its own list", (await listExtraFolders(file, path.join(base, "other"))).length === 0);
  check("adding twice keeps one", (await addExtraFolder(file, ws, notes), (await listExtraFolders(file, ws)).length === 1));
  check("a file with a bad entry is read safely", await (async () => {
    const bad = path.join(base, "bad.json");
    await fs.writeFile(bad, JSON.stringify({ workspaces: { [ws]: ["relative/path", 5, notes] } }));
    return (await listExtraFolders(bad, ws)).join() === notes;
  })());
  check("a file that is not JSON gives no folders", await (async () => {
    const bad = path.join(base, "bad2.json");
    await fs.writeFile(bad, "{{{");
    return (await listExtraFolders(bad, ws)).length === 0;
  })());
  check("removing works", (await removeExtraFolder(file, ws, notes)) && (await listExtraFolders(file, ws)).length === 0);
  check("removing a folder that is not listed says so", !(await removeExtraFolder(file, ws, notes)));
  const limitFile = path.join(base, "limit.json");
  for (let i = 0; i < MAX_EXTRA_FOLDERS; i++) {
    const d = path.join(base, `d${i}`);
    await fs.mkdir(d);
    await addExtraFolder(limitFile, ws, d);
  }
  check("the limit is enforced", !(await addExtraFolder(limitFile, ws, notes)).ok);

  console.log("\nreading an extra folder:");
  const ctx: ToolContext = { workspaceRoot: ws, log: () => {} };
  const folders = [notes];
  const read = withExtraFolders(readFileTool, () => folders);
  const text = (r: { output: unknown }) => JSON.stringify(r.output);
  const r1 = await read.execute({ path: path.join(notes, "todo.txt") }, ctx);
  check("a full path inside the folder is read", r1.ok && text(r1).includes("buy milk"));
  const r2 = await read.execute({ path: path.join(notes, "sub", "deep.txt") }, ctx);
  check("a file in a sub-folder is read", r2.ok && text(r2).includes("deep milk"));
  const r3 = await read.execute({ path: path.join(notes, ".env") }, ctx);
  check("a protected file in the folder is refused", !r3.ok && !JSON.stringify(r3).includes("abc"));
  const r4 = await read.execute({ path: path.join(notes, "link.txt") }, ctx);
  check("a link that leads out of the folder is refused", !r4.ok && !JSON.stringify(r4).includes("private data"));
  const r5 = await read.execute({ path: path.join(outside, "private.txt") }, ctx);
  check("a folder that was not added stays refused", !r5.ok && !JSON.stringify(r5).includes("private data"));
  const r6 = await read.execute({ path: path.join(notes, "..", "outside", "private.txt") }, ctx);
  check("a .. path out of the folder is refused", !r6.ok && !JSON.stringify(r6).includes("private data"));
  const r7 = await read.execute({ path: "main.txt" }, ctx);
  check("a workspace file still reads", r7.ok && text(r7).includes("workspace file"));
  const r8 = await read.execute({ path: path.join(ws, "main.txt") }, ctx);
  check("a full path in the workspace still reads", r8.ok && text(r8).includes("workspace file"));
  // A folder reached through a link: the stored folder is the real path, the model types the linked one.
  const linked = path.join(base, "notes-link");
  await fs.symlink(notes, linked);
  const r10 = await read.execute({ path: path.join(linked, "todo.txt") }, ctx);
  check("a path that reaches the folder through a link is read", r10.ok && text(r10).includes("buy milk"));
  const r11 = await read.execute({ path: path.join(linked, ".env") }, ctx);
  check("a protected file is still refused through the link", !r11.ok && !JSON.stringify(r11).includes("abc"));
  const r12 = await read.execute({ path: path.join(linked, "link.txt") }, ctx);
  check("a link that leads out of the folder is still refused through the link", !r12.ok && !JSON.stringify(r12).includes("private data"));
  const sibling = path.join(base, "notes-evil");
  await fs.mkdir(sibling);
  await fs.writeFile(path.join(sibling, "x.txt"), "evil\n");
  const r9 = await read.execute({ path: path.join(sibling, "x.txt") }, ctx);
  check("a folder whose name starts the same is not allowed", !r9.ok);

  const list = withExtraFolders(listDirectoryTool, () => folders);
  const l1 = await list.execute({ path: notes }, ctx);
  check("a listing works and says which folder it is relative to", l1.ok && text(l1).includes("todo.txt") && (l1.output as { relativeTo?: string }).relativeTo === notes);
  const g = withExtraFolders(grepTool, () => folders);
  const g1 = await g.execute({ pattern: "milk", path: notes }, ctx);
  check("a search works in the folder", g1.ok && text(g1).includes("todo.txt"));
  check("a search does not show the protected file", g1.ok && !text(g1).includes("abc"));

  console.log("\nwhat the model is told, and what stays blocked:");
  check("the description lists the folder", read.description.includes(notes));
  folders.length = 0;
  check("with no folders the description is the plain one", read.description === readFileTool.description);
  check("with no folders a full path is refused again", !(await read.execute({ path: path.join(notes, "todo.txt") }, ctx)).ok);
  folders.push(notes);
  const registry = defaultToolRegistry(undefined, { extraFolders: () => folders });
  const edit = registry.get("edit_file")!;
  const e1 = await edit.execute({ path: path.join(notes, "new.txt"), content: "x" }, ctx);
  check("edit_file cannot write in an extra folder", !e1.ok && !(await fs.stat(path.join(notes, "new.txt")).then(() => true, () => false)));
  const del = registry.get("delete_file")!;
  const d1 = await del.execute({ path: path.join(notes, "todo.txt") }, ctx);
  check("delete_file cannot delete in an extra folder", !d1.ok && (await fs.stat(path.join(notes, "todo.txt")).then(() => true, () => false)));
  check("the registry read tool uses the folder", (await registry.get("read_file")!.execute({ path: path.join(notes, "todo.txt") }, ctx)).ok);
  check("without the option nothing changes", !(await defaultToolRegistry().get("read_file")!.execute({ path: path.join(notes, "todo.txt") }, ctx)).ok);

  console.log("\n/folders:");
  const slashFile = path.join(base, "slash.json");
  const run = async (args: string, w: string | null = ws) => {
    const r = await resolveSlashCommand(`/folders ${args}`.trim(), undefined, undefined, w, slashFile);
    return r.kind === "message" ? r.text : "";
  };
  check("with no folders it says so and shows usage", /No extra folders/.test(await run("")) && /read/i.test(await run("")));
  check("add works", /Added/.test(await run(`add ${notes}`)));
  check("the list shows it", (await run("")).includes(notes));
  check("a refused folder is explained", /Not added/.test(await run(`add ${path.join(ws, "main.txt")}`)));
  check("remove works", /Removed/.test(await run(`remove ${notes}`)));
  check("no workspace is explained", /Choose a workspace/.test(await run("", null)));
  check("a bad subcommand shows usage", /\/folders add/.test(await run("delete x")));
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed.");
