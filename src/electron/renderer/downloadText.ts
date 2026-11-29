/** The line under the download bar. */
export function downloadLabelText(opts: { downloaded: string; total: string; bytesPerSecond: string | null; stalled: boolean }): string {
  const base = `Downloading model: ${opts.downloaded} / ${opts.total}`;
  if (opts.stalled) return `${base} — waiting for data…`;
  return opts.bytesPerSecond ? `${base} — ${opts.bytesPerSecond}/s` : base;
}

/** No new bytes for this long means the download has stalled: the speed shown last is no longer true. */
export const STALL_AFTER_MS = 4000;

export function isStalled(lastEventAt: number, now: number): boolean {
  return lastEventAt > 0 && now - lastEventAt >= STALL_AFTER_MS;
}

/** The message main.ts gives when the person cancels a download. */
export const CANCELLED_MESSAGE = "Download cancelled.";

/** What to show after a failed start. A cancel is the person's own choice, so it is a quiet note and not an error. */
export function startFailureMessage(text: string): { text: string; isNote: boolean } {
  if (text.trim() === CANCELLED_MESSAGE) return { text: "Download stopped. Press Start session to begin it again.", isNote: true };
  return { text, isNote: false };
}
