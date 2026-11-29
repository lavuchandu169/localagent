import { downloadLabelText, isStalled, STALL_AFTER_MS, startFailureMessage } from "../../electron/renderer/downloadText.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

console.log("downloadLabelText:");
check("with a speed", downloadLabelText({ downloaded: "87MB", total: "469MB", bytesPerSecond: "13MB", stalled: false }) === "Downloading model: 87MB / 469MB — 13MB/s");
check("without a speed yet", downloadLabelText({ downloaded: "0MB", total: "469MB", bytesPerSecond: null, stalled: false }) === "Downloading model: 0MB / 469MB");
check("a stalled download does not show the old speed", downloadLabelText({ downloaded: "87MB", total: "469MB", bytesPerSecond: "13MB", stalled: true }) === "Downloading model: 87MB / 469MB — waiting for data…");

console.log("\nisStalled:");
check("not stalled before any event", !isStalled(0, 100000));
check("not stalled just after an event", !isStalled(1000, 1000 + STALL_AFTER_MS - 1));
check("stalled after the limit", isStalled(1000, 1000 + STALL_AFTER_MS));

console.log("\nstartFailureMessage:");
check("a cancel is a quiet note, not an error", startFailureMessage("Download cancelled.").isNote === true && /Press Start session/.test(startFailureMessage("Download cancelled.").text));
check("a cancel with spaces around it is still a cancel", startFailureMessage("  Download cancelled.\n").isNote);
check("a real error stays an error and keeps its text", startFailureMessage("Could not start the model. x").isNote === false && startFailureMessage("Could not start the model. x").text === "Could not start the model. x");

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
