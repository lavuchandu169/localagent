import { summarizeToolCall, fullCallText, containsHiddenCharacters, makeHiddenCharactersVisible, describeSkillApproval } from "../../electron/renderer/toolSummary.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("summarizeToolCall:");
check("a read while running", summarizeToolCall("read_file", { path: "src/math.js" }, false) === "Reading src/math.js");
check("a read when done", summarizeToolCall("read_file", { path: "src/math.js" }, true) === "Read src/math.js");
check("a command", summarizeToolCall("run_command", { command: "node test/math.test.js" }, true) === "Ran node test/math.test.js");
check("a search", summarizeToolCall("grep", { pattern: "MAX_", path: "src" }, true) === "Searched for MAX_");
check("a web search", summarizeToolCall("web_search", { query: "node fs" }, false) === "Searching the web for node fs");
check("a listing with no path means the workspace folder", summarizeToolCall("list_directory", {}, true) === "Listed the workspace folder");
check("a listing of . means the workspace folder", summarizeToolCall("list_directory", { path: "." }, false) === "Listing the workspace folder");
check("a listing of a real folder names it", summarizeToolCall("list_directory", { path: "src" }, true) === "Listed src");
check("a known tool with no detail gives just the verb", summarizeToolCall("read_file", {}, false) === "Reading");
check("a long detail is cut with an ellipsis", summarizeToolCall("run_command", { command: "x".repeat(300) }, true).length < 110 && summarizeToolCall("run_command", { command: "x".repeat(300) }, true).endsWith("…"));
check("line breaks in a command become spaces", summarizeToolCall("run_command", { command: "echo a\necho b" }, true) === "Ran echo a echo b");
check("an unknown tool keeps its name and arguments", summarizeToolCall("github_create_issue", { title: "Bug" }, true) === 'github_create_issue({"title":"Bug"})');
check("an unknown tool with no arguments is just its name", summarizeToolCall("ping", {}, true) === "ping");
check("a non-string argument does not throw", summarizeToolCall("read_file", { path: 5 as unknown as string }, true) === "Read");
check("an argument that cannot be turned into JSON does not throw", (() => { const a: Record<string, unknown> = {}; a.self = a; return summarizeToolCall("mystery", a, true) === "mystery"; })());

console.log("\nfullCallText (what an approval prompt shows):");
{
  const tail = "; rm -rf ~/important";
  const command = "echo safe" + "a".repeat(300) + tail;
  const full = fullCallText("run_command", { command });
  check("the tail of a long command is not cut", full.includes(tail));
  check("the title would have cut that same command", !summarizeToolCall("run_command", { command }, false).includes("rm -rf"));
  check("the whole padding is kept", full.includes("a".repeat(300)));
  check("runs of spaces are kept", fullCallText("run_command", { command: "a" + " ".repeat(50) + "b" }).includes(" ".repeat(50)));
  check("a line break in a command is visible as \\n", fullCallText("run_command", { command: "a\nrm -rf b" }).includes("a\\nrm -rf b"));
  check("it starts with the tool name", full.startsWith("run_command\n"));
  check("every argument is listed", fullCallText("edit_file", { path: "a.js", content: "x" }).includes('"path": "a.js"') && fullCallText("edit_file", { path: "a.js", content: "x" }).includes('"content": "x"'));
  check("a call with no arguments still renders", fullCallText("ping", {}) === "ping\n{}");
  check("arguments that cannot be turned into JSON do not throw", (() => { const a: Record<string, unknown> = {}; a.self = a; return fullCallText("m", a).startsWith("m\n"); })());
}

console.log("\nhidden characters in an approval prompt:");
{
  const rlo = "\u202E";
  const sneaky = `echo ok ${rlo}txt.sh hs`;
  const full = fullCallText("run_command", { command: sneaky });
  check("a right-to-left override is not drawn raw", !full.includes(rlo));
  check("it is shown as its code", full.includes("\\u202E"));
  check("a zero-width space is shown as its code", makeHiddenCharactersVisible("a\u200Bb") === "a\\u200Bb");
  check("a line separator is shown as its code", makeHiddenCharactersVisible("a\u2028b") === "a\\u2028b");
  check("a character outside the basic plane (a tag character) is shown as its code", makeHiddenCharactersVisible("a\u{E0041}b") === "a\\u{E0041}b");
  check("ordinary text, accents and emoji are left alone", makeHiddenCharactersVisible("café 日本 😀 a-b") === "café 日本 😀 a-b");
  check("containsHiddenCharacters sees an override", containsHiddenCharacters(sneaky));
  check("containsHiddenCharacters is false for plain text", !containsHiddenCharacters("echo hello"));
  check("the same test twice gives the same answer (no sticky regex state)", containsHiddenCharacters(sneaky) && containsHiddenCharacters(sneaky));
  check("the short title does not draw the override either", !summarizeToolCall("run_command", { command: sneaky }, false).includes(rlo));
  check("a hidden character in the tool name is shown too", !fullCallText(`x${rlo}y`, {}).includes(rlo));
}

console.log("\nproject instructions and skills in plain words:");
{
  const args = { id: "project-instructions", name: "AGENTS.md", body: "# Rules\n- Use pnpm.", source: "user" };
  check("the title names the file and does not show JSON", summarizeToolCall("load_skill", args, false) === "Reading the project instructions in AGENTS.md" && !summarizeToolCall("load_skill", args, false).includes("{"));
  check("the title changes once it is done", summarizeToolCall("load_skill", args, true) === "Using the project instructions in AGENTS.md");
  check("a skill reads as a skill", summarizeToolCall("load_skill", { id: "deploy", name: "Deploy", body: "x" }, true) === "Loaded the skill Deploy");
  const d = describeSkillApproval("load_skill", args);
  check("the card asks a plain question", d?.question === "Use these instructions?" && d.approveLabel === "Use them" && d.denyLabel === "Skip");
  check("the card names the file and says it lasts the whole session", !!d && d.intro.includes("AGENTS.md") && /whole session/.test(d.intro));
  check("the card shows the whole file text, not JSON", d?.body === "# Rules\n- Use pnpm.");
  check("a long file is not shortened", describeSkillApproval("load_skill", { ...args, body: "x".repeat(20000) })?.body.length === 20000);
  check("a hidden character in the file is shown as a code", !describeSkillApproval("load_skill", { ...args, body: "a\u202Eb" })!.body.includes("\u202E"));
  check("a hidden character in the file name is shown as a code", !describeSkillApproval("load_skill", { ...args, name: "A\u202EM.md" })!.intro.includes("\u202E"));
  check("a skill gets its own question", describeSkillApproval("load_skill", { id: "deploy", name: "Deploy", body: "x" })?.question === "Use this skill?");
  const skill = { id: "deploy", name: "Deploy helper", description: "Pushes a release", triggers: ["deploy", "release"], body: "do it", source: "user", overridesBuiltin: true };
  const sd = describeSkillApproval("load_skill", skill)!;
  check("a skill's real id is shown next to its name", sd.details.some((l) => l === "Skill id: deploy"));
  check("what makes a skill run is shown", sd.details.some((l) => l === "Runs when the task mentions: deploy, release"));
  check("a skill that replaces a built-in one says so", sd.details.some((l) => /replaces the built-in skill/.test(l) && l.includes("deploy")));
  check("a skill's description is shown", sd.details.some((l) => l.includes("Pushes a release")));
  check("a skill that replaces nothing does not claim to", !describeSkillApproval("load_skill", { ...skill, overridesBuiltin: false })!.details.some((l) => /replaces/.test(l)));
  check("hidden characters in the id, triggers and description are shown as codes", !JSON.stringify(describeSkillApproval("load_skill", { ...skill, id: "d\u202Ex", triggers: ["a\u200Bb"], description: "q\u202Er" })!.details).match(/[\u202E\u200B]/));
  check("project instructions show no skill id line", describeSkillApproval("load_skill", args)!.details.every((l) => !l.startsWith("Skill id")));
  check("project instructions with triggers and a description list them too", describeSkillApproval("load_skill", { ...args, description: "Standing rules", triggers: ["x"] })!.details.length === 2);
  check("another tool is not described this way", describeSkillApproval("run_command", { command: "ls" }) === null);
  check("a load_skill with no body is not described this way", describeSkillApproval("load_skill", { id: "x" }) === null);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
