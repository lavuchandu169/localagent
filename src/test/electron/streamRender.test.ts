import { createStreamRenderer } from "../../electron/renderer/streamRender.js";
import { isNearBottom, nextPinned, NEAR_BOTTOM_PX } from "../../electron/renderer/streamScroll.js";

let failures = 0;
function check(name: string, cond: boolean) {
  if (cond) console.log(`  ok - ${name}`);
  else {
    failures++;
    console.error(`  FAIL - ${name}`);
  }
}

/** A fake clock and frame queue: run() fires every scheduled frame once, advancing the clock by `ms` first. */
function harness(minIntervalMs = 50) {
  let time = 1000;
  const frames: Array<() => void> = [];
  const drawn: string[] = [];
  const r = createStreamRenderer({ draw: (t) => drawn.push(t), minIntervalMs, now: () => time, scheduleFrame: (cb) => frames.push(cb) });
  return {
    r,
    drawn,
    frames,
    advance(ms: number) { time += ms; },
    run(ms = 16) {
      time += ms;
      const batch = frames.splice(0, frames.length);
      batch.forEach((f) => f());
    },
  };
}

console.log("createStreamRenderer:");
{
  const h = harness();
  h.r.update("a");
  check("nothing is drawn before a frame", h.drawn.length === 0);
  h.run();
  check("the first text is drawn at the first frame", h.drawn.join() === "a");
  for (const t of ["ab", "abc", "abcd"]) h.r.update(t);
  check("many updates before a frame schedule one frame", h.frames.length === 1);
  h.run(16);
  check("a frame inside the minimum interval does not draw yet", h.drawn.join() === "a");
  h.run(50);
  check("a later frame draws only the newest text", h.drawn.join() === "a,abcd");
}
{
  const h = harness();
  h.r.update("x");
  h.r.flush();
  check("flush draws at once", h.drawn.join() === "x");
  h.r.flush();
  check("a second flush with nothing new draws nothing", h.drawn.length === 1);
  h.run();
  check("a frame scheduled before the flush does not draw again", h.drawn.length === 1);
  h.r.update("x");
  check("the same text again is not scheduled", h.frames.length === 0);
}
{
  const h = harness();
  h.r.update("old");
  h.r.cancel();
  h.run();
  check("cancel drops pending text", h.drawn.length === 0);
  h.r.update("new");
  h.run();
  check("the renderer works again after cancel", h.drawn.join() === "new");
  h.r.update("new");
  h.r.cancel();
  h.r.update("new");
  h.run(60);
  check("text equal to the one drawn before cancel is drawn again after it", h.drawn.join() === "new,new");
}
{
  const h = harness(0);
  h.r.update("1");
  h.run(1);
  h.r.update("2");
  h.run(1);
  check("with no minimum interval every frame can draw", h.drawn.join() === "1,2");
}

console.log("\nisNearBottom:");
{
  check("at the very end", isNearBottom(1000, 600, 400));
  check("within the threshold", isNearBottom(1000, 600 - NEAR_BOTTOM_PX, 400));
  check("just past the threshold", !isNearBottom(1000, 600 - NEAR_BOTTOM_PX - 1, 400));
  check("scrolled to the top of a long log", !isNearBottom(5000, 0, 400));
  check("a log shorter than the view counts as at the bottom", isNearBottom(200, 0, 400));
}

console.log("\nnextPinned:");
{
  const base = { pinned: true, scrollTop: 600, lastAutoTop: 600, scrollHeight: 1000, clientHeight: 400 };
  check("a scroll the app caused stays pinned even after the page grew a lot", nextPinned({ ...base, scrollHeight: 1800 }) === true);
  check("the reader scrolling up unpins", nextPinned({ ...base, scrollTop: 100 }) === false);
  check("the reader scrolling up only a little stays pinned (still near the end)", nextPinned({ ...base, scrollTop: 560 }) === true);
  check("the reader returning to the end pins again", nextPinned({ pinned: false, scrollTop: 590, lastAutoTop: 100, scrollHeight: 1000, clientHeight: 400 }) === true);
  check("an unpinned reader below the app's last position but far from the end stays unpinned", nextPinned({ pinned: false, scrollTop: 300, lastAutoTop: 100, scrollHeight: 3000, clientHeight: 400 }) === false);
  check("the view clamped by a shorter page, at the new end, stays pinned", nextPinned({ pinned: true, scrollTop: 450, lastAutoTop: 600, scrollHeight: 850, clientHeight: 400 }) === true);
  check("an unpinned reader stays unpinned when the page grows", nextPinned({ pinned: false, scrollTop: 100, lastAutoTop: 100, scrollHeight: 2000, clientHeight: 400 }) === false);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll tests passed.");
