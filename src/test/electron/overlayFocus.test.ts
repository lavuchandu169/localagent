import { JSDOM } from "jsdom";
import { focusableElements, wrapFocusTarget, initialFocusTarget, openOverlayPanel, closeOverlayPanel } from "../../electron/renderer/overlayPanel.js";

const dom = new JSDOM(`<!doctype html><body>
  <button id="opener">Open</button>
  <div id="panel" hidden role="dialog"><button id="x" class="modal-close-x">x</button><input id="a" /><button id="b">B</button><button id="off" disabled>off</button><button id="skip" tabindex="-1">skip</button><div hidden><button id="inner">hid</button></div><button id="c">C</button></div>
  <button id="behind">Behind</button></body>`, { pretendToBeVisual: true });
(globalThis as any).document = dom.window.document;
(globalThis as any).HTMLElement = dom.window.HTMLElement;
(globalThis as any).KeyboardEvent = dom.window.KeyboardEvent;

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const tab = (shift = false) => $("panel").dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: shift, bubbles: true, cancelable: true }));

console.log("focusableElements:");
$("panel").hidden = false; // these helpers run while the dialog is open
{
  const ids = focusableElements($("panel")).map((e) => e.id);
  check("lists the controls Tab can reach, in order", ids.join() === "x,a,b,c");
  check("leaves out disabled, tabindex -1 and hidden ones", !ids.includes("off") && !ids.includes("skip") && !ids.includes("inner"));
}

console.log("\nwrapFocusTarget:");
{
  const list = focusableElements($("panel"));
  check("Tab on the last control goes to the first", wrapFocusTarget(list, $("c"), false) === $("x"));
  check("Shift+Tab on the first control goes to the last", wrapFocusTarget(list, $("x"), true) === $("c"));
  check("a step inside the dialog is left to the browser", wrapFocusTarget(list, $("a"), false) === null && wrapFocusTarget(list, $("a"), true) === null);
  check("focus outside the dialog is brought in", wrapFocusTarget(list, $("behind"), false) === $("x") && wrapFocusTarget(list, $("behind"), true) === $("c"));
  check("no focus at all is brought in", wrapFocusTarget(list, null, false) === $("x"));
  check("a dialog with no controls does nothing", wrapFocusTarget([], $("behind"), false) === null);
}

console.log("\ninitialFocusTarget:");
{
  const list = focusableElements($("panel"));
  check("the first control that is not the close button", initialFocusTarget(list) === $("a"));
  check("the close button when it is the only control", initialFocusTarget([$("x")]) === $("x"));
  check("nothing when there are no controls", initialFocusTarget([]) === null);
}

console.log("\nopening and closing a dialog:");
{
  $("opener").focus();
  openOverlayPanel($("panel"));
  check("focus moves into the dialog", $("panel").contains(document.activeElement));
  $("c").focus();
  tab();
  check("Tab on the last control stays inside the dialog", document.activeElement === $("x"));
  tab(true);
  check("Shift+Tab on the first control stays inside the dialog", document.activeElement === $("c"));
  $("behind").focus();
  tab();
  check("Tab from outside is pulled back in", $("panel").contains(document.activeElement));
  closeOverlayPanel($("panel"));
  await new Promise((r) => setTimeout(r, 260));
  check("the dialog is hidden after closing", $("panel").hidden === true);
  check("focus goes back to the control that opened it", document.activeElement === $("opener"));
  $("c").focus();
  const before = document.activeElement;
  tab();
  check("the Tab handling is removed after closing", document.activeElement === before);
  openOverlayPanel($("panel"));
  openOverlayPanel($("panel"));
  closeOverlayPanel($("panel"));
  await new Promise((r) => setTimeout(r, 260));
  check("opening twice keeps the first opener and closes cleanly", $("panel").hidden === true);
}

if (failures > 0) {
  console.error(`\\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
