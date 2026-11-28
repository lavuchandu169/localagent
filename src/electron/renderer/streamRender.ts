export interface StreamRenderer {
  /** Gives the newest full text. It is drawn at the next allowed frame. */
  update(text: string): void;
  /** Draws the newest text now, if it has not been drawn yet. */
  flush(): void;
  /** Forgets any pending text without drawing it. */
  cancel(): void;
}

/**
 * Draws a growing text while it streams in, at most once per frame and at
 * most once per `minIntervalMs`. A long answer is parsed again for every
 * draw, so the interval keeps the cost flat however fast tokens arrive.
 * The clock and the frame scheduler are injectable so this can be tested
 * without a browser.
 */
export function createStreamRenderer(options: {
  draw: (text: string) => void;
  minIntervalMs?: number;
  now?: () => number;
  scheduleFrame?: (cb: () => void) => void;
}): StreamRenderer {
  const minInterval = options.minIntervalMs ?? 50;
  const now = options.now ?? (() => performance.now());
  const schedule = options.scheduleFrame ?? ((cb: () => void) => requestAnimationFrame(cb));
  let latest = "";
  let drawn: string | null = null;
  let lastDrawAt = -Infinity;
  let scheduled = false;
  let generation = 0;

  function drawNow() {
    if (latest === drawn) return;
    drawn = latest;
    lastDrawAt = now();
    options.draw(latest);
  }

  function onFrame(myGeneration: number) {
    if (myGeneration !== generation) return;
    scheduled = false;
    if (now() - lastDrawAt < minInterval) {
      scheduled = true;
      schedule(() => onFrame(myGeneration));
      return;
    }
    drawNow();
  }

  return {
    update(text) {
      latest = text;
      if (scheduled || text === drawn) return;
      scheduled = true;
      const g = generation;
      schedule(() => onFrame(g));
    },
    flush() {
      generation++;
      scheduled = false;
      drawNow();
    },
    cancel() {
      generation++;
      scheduled = false;
      latest = "";
      drawn = null;
    },
  };
}
