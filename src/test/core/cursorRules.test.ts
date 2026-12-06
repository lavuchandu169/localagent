import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { discoverProjectInstructions } from "../../skillLoader.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

async function withWorkspace(fn: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-cursor-rules-"));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

console.log("\nCursor rules as a fallback for AGENTS.md:");
await withWorkspace(async (root) => {
  await fs.writeFile(path.join(root, ".cursorrules"), "Use tabs.\n");
  const found = await discoverProjectInstructions(root);
  check(".cursorrules is read when there is no AGENTS.md or CLAUDE.md", found?.body === "Use tabs.");
  check("it is named for the file it came from", found?.name === ".cursorrules");
  check("it is user-sourced (a repo controls it, so it needs approval)", found?.source === "user");
  await fs.writeFile(path.join(root, "AGENTS.md"), "Use spaces.\n");
  check("AGENTS.md wins over .cursorrules", (await discoverProjectInstructions(root))?.body === "Use spaces.");
});

await withWorkspace(async (root) => {
  const dir = path.join(root, ".cursor", "rules");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "b-style.mdc"), "---\ndescription: style\nglobs: **/*.ts\nalwaysApply: true\n---\nPrefer const.\n");
  await fs.writeFile(path.join(dir, "a-tests.md"), "Write tests first.\n");
  await fs.writeFile(path.join(dir, "ignore.txt"), "not a rule\n");
  await fs.writeFile(path.join(dir, "empty.mdc"), "---\nalwaysApply: true\n---\n\n");
  const found = await discoverProjectInstructions(root);
  check(".cursor/rules files are read", !!found?.body.includes("Prefer const.") && !!found?.body.includes("Write tests first."));
  check("the YAML block at the top of a rule is removed", !found?.body.includes("alwaysApply") && !found?.body.includes("globs"));
  check("only .md and .mdc files are read", !found?.body.includes("not a rule"));
  check("rules come in file-name order", (found?.body.indexOf("Write tests first.") ?? 9) < (found?.body.indexOf("Prefer const.") ?? 0));
  check("it is named .cursor/rules", found?.name === ".cursor/rules");
  await fs.writeFile(path.join(root, ".cursorrules"), "Old file.\n");
  check(".cursorrules wins over .cursor/rules", (await discoverProjectInstructions(root))?.body === "Old file.");
});

await withWorkspace(async (root) => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "localagent-cursor-outside-"));
  try {
    await fs.writeFile(path.join(outside, "secret.mdc"), "SECRET OUTSIDE\n");
    const dir = path.join(root, ".cursor", "rules");
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.join(outside, "secret.mdc"), path.join(dir, "link.mdc")).catch(() => {});
    const found = await discoverProjectInstructions(root);
    check("a symlinked rule file is not followed", found === null || !found.body.includes("SECRET OUTSIDE"));
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(path.join(root, ".cursor"), { recursive: true });
    await fs.symlink(outside, dir).catch(() => {});
    await fs.writeFile(path.join(outside, "x.mdc"), "SECRET DIR\n");
    const viaDir = await discoverProjectInstructions(root);
    check("a symlinked rules folder is not followed", viaDir === null || !viaDir.body.includes("SECRET DIR"));
    await fs.rm(path.join(root, ".cursor"), { recursive: true, force: true });
    await fs.mkdir(path.join(outside, "rules"), { recursive: true });
    await fs.writeFile(path.join(outside, "rules", "y.mdc"), "SECRET PARENT\n");
    await fs.symlink(outside, path.join(root, ".cursor")).catch(() => {});
    const viaParent = await discoverProjectInstructions(root);
    check("a symlinked .cursor folder is not followed", viaParent === null || !viaParent.body.includes("SECRET PARENT"));
  } finally {
    await fs.rm(outside, { recursive: true, force: true });
  }
});

await withWorkspace(async (root) => {
  const dir = path.join(root, ".cursor", "rules");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "a.mdc"), "x".repeat(30_000));
  await fs.writeFile(path.join(dir, "b.mdc"), "y".repeat(30_000));
  const found = await discoverProjectInstructions(root);
  check("the total size of the rules is capped", !!found && found.body.length < 45_000 && !found.body.includes("y"));
});

await withWorkspace(async (root) => {
  check("no instruction files gives null", (await discoverProjectInstructions(root)) === null);
});

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
