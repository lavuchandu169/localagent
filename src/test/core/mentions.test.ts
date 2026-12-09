import { parseRangeMention, activeMention, applyMention, extractMentions, looksLikeFilePath, rankPaths, splitMentionPath } from "../../mentions.js";

let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) console.log(`ok   ${name}`);
  else {
    failed++;
    console.log(`FAIL ${name}`);
  }
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// activeMention: is the caret inside an @word?
check("an @ at the start opens a mention", same(activeMention("@sr", 3), { start: 0, end: 3, query: "sr" }));
check("an @ after a space opens a mention", same(activeMention("read @src/a", 11), { start: 5, end: 11, query: "src/a" }));
check("a bare @ gives an empty query", same(activeMention("look at @", 9), { start: 8, end: 9, query: "" }));
check("an email address is not a mention", activeMention("mail me@x.com", 13) === null);
check("a caret after a space is not in a mention", activeMention("@src/a ", 7) === null);
check("only the text before the caret is the query", same(activeMention("@src/agent.ts", 4), { start: 0, end: 4, query: "src" }));
check("a second @ inside one word is not a mention", activeMention("@a@b", 4) === null);
check("plain text is not a mention", activeMention("hello world", 5) === null);
check("a caret on a new line finds the mention on that line", same(activeMention("one\n@two", 8), { start: 4, end: 8, query: "two" }));

// extractMentions: which @paths does the finished message hold?
check("finds one path", same(extractMentions("fix @src/a.ts please"), ["src/a.ts"]));
check("finds several paths in order", same(extractMentions("@a.ts and @b/c.ts"), ["a.ts", "b/c.ts"]));
check("drops a repeated path", same(extractMentions("@a.ts then @a.ts"), ["a.ts"]));
check("drops punctuation after the path", same(extractMentions("see @a.ts, @b.ts. Or (@c.ts)?"), ["a.ts", "b.ts", "c.ts"]));
check("ignores an email address", same(extractMentions("me@x.com"), []));
check("ignores a bare @", same(extractMentions("what is @ for"), []));
check("keeps a dot inside the name", same(extractMentions("@package.json"), ["package.json"]));
check("returns nothing for plain text", same(extractMentions("no mention here"), []));
check("finds a path at the start of a later line", same(extractMentions("first\n@x.ts"), ["x.ts"]));

// rankPaths: the list the person sees
const files = ["src/agent.ts", "src/tools/readFile.ts", "README.md", "src/agentLoop.test.ts", "docs/agents.md", "package.json"];
check("an exact file name ranks first", rankPaths("readme.md", files)[0] === "README.md");
check("a name that starts with the query beats one that only contains it", rankPaths("agent", files)[0] === "src/agent.ts");
check("matching is case-insensitive", rankPaths("PACKAGE", files)[0] === "package.json");
check("a path part matches", rankPaths("tools/read", files)[0] === "src/tools/readFile.ts");
check("letters in order match as a last resort", rankPaths("rdfl", files).includes("src/tools/readFile.ts"));
check("a non-match is left out", !rankPaths("zzz", files).length);
check("an empty query lists files, shallow ones first", rankPaths("", files)[0] === "README.md");
check("the limit is respected", rankPaths("", files, 2).length === 2);
check("the list has no repeated path", new Set(rankPaths("a", files)).size === rankPaths("a", files).length);

// applyMention: choosing from the list
{
  const r = applyMention("read @sr now", { start: 5, end: 8, query: "sr" }, "src/agent.ts");
  check("the typed part is replaced by the full path", r.text === "read @src/agent.ts now");
  check("no second space is added before an existing space", !r.text.includes("  "));
  check("the caret ends after the path and its space", r.caret === "read @src/agent.ts ".length);
}
{
  const r = applyMention("@sr", { start: 0, end: 3, query: "sr" }, "src/agent.ts");
  check("a space is added at the end of the text", r.text === "@src/agent.ts ");
  check("the caret follows that space", r.caret === r.text.length);
}

// looksLikeFilePath: is a mention worth a message when it cannot be used?
check("a path with a folder looks like a file", looksLikeFilePath("src/a.ts"));
check("a name with an extension looks like a file", looksLikeFilePath("README.md"));
check("a decorator does not look like a file", !looksLikeFilePath("Injectable"));
check("a person's handle does not look like a file", !looksLikeFilePath("alice"));

console.log("folders in the list:");
check("a folder ranks by its own name", rankPaths("elec", ["src/electron/", "src/agent.ts"])[0] === "src/electron/");
check("a folder path is split with its slash kept", same(splitMentionPath("src/electron/"), { name: "electron/", dir: "src" }));
check("a file path is split as before", same(splitMentionPath("src/a.ts"), { name: "a.ts", dir: "src" }));
check("a top folder has no parent", same(splitMentionPath("src/"), { name: "src/", dir: "" }));
check("a folder mention keeps its slash", same(extractMentions("see @src/electron/ now"), ["src/electron/"]));

console.log("line ranges:");
check("a range gives the file and both lines", same(parseRangeMention("src/a.ts:10-30"), { path: "src/a.ts", start: 10, end: 30 }));
check("one line is a range of one", same(parseRangeMention("src/a.ts:7"), { path: "src/a.ts", start: 7, end: 7 }));
check("a plain file has no range", parseRangeMention("src/a.ts") === null);
check("a colon with no digits is no range", parseRangeMention("src/a.ts:") === null);
check("extractMentions keeps the range", same(extractMentions("fix @src/a.ts:10-30."), ["src/a.ts:10-30"]));

if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
