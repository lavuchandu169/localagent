import { moveSelection } from "../../electron/renderer/mentionPicker.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("moveSelection:");
check("down moves to the next row", moveSelection(0, 3, "ArrowDown") === 1);
check("down from the last row wraps to the first", moveSelection(2, 3, "ArrowDown") === 0);
check("up moves to the previous row", moveSelection(2, 3, "ArrowUp") === 1);
check("up from the first row wraps to the last", moveSelection(0, 3, "ArrowUp") === 2);
check("an empty list stays at zero", moveSelection(0, 0, "ArrowDown") === 0);
check("a one-row list stays on that row", moveSelection(0, 1, "ArrowUp") === 0 && moveSelection(0, 1, "ArrowDown") === 0);

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
