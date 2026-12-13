import { formatBackgroundBadge } from "../../electron/renderer/backgroundBadge.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("formatBackgroundBadge:");
check("nothing running: no badge", formatBackgroundBadge([]) === null);
const one = formatBackgroundBadge([{ id: "bg1", command: "npm run dev" }]);
check("one command: singular text, and the tooltip names it", one?.text === "▶ 1 background command" && one.title.includes("bg1: npm run dev"));
const two = formatBackgroundBadge([{ id: "bg1", command: "npm run dev" }, { id: "bg2", command: "npm test -- --watch" }]);
check("two commands: plural text, and the tooltip lists both", two?.text === "▶ 2 background commands" && two.title.includes("bg2: npm test -- --watch") && two.title.includes("bg1:"));

console.log(failures === 0 ? "\nAll tests passed." : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
