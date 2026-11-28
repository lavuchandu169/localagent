/** How close to the bottom (in pixels) still counts as "at the bottom". */
export const NEAR_BOTTOM_PX = 80;

/**
 * True when the reader is at, or close to, the end of the log. While a
 * reply streams in, the log follows the end only for such a reader: someone
 * who scrolled up to read earlier text is left where they are.
 */
export function isNearBottom(scrollHeight: number, scrollTop: number, clientHeight: number, threshold = NEAR_BOTTOM_PX): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/**
 * Decides whether the log should keep following the end after a scroll event.
 * `lastAutoTop` is where the app itself last put the view. A scroll event is
 * also fired for the app's own scroll, and the page can grow a lot before that
 * event arrives (a table or code block appears), so "far from the bottom" alone
 * would wrongly read as the reader scrolling up. Only a move to above the
 * app's own position counts as the reader leaving the end.
 */
export function nextPinned(state: { pinned: boolean; scrollTop: number; lastAutoTop: number; scrollHeight: number; clientHeight: number }): boolean {
  const near = isNearBottom(state.scrollHeight, state.scrollTop, state.clientHeight);
  const movedAboveAppPosition = state.scrollTop < state.lastAutoTop - 2;
  return movedAboveAppPosition ? near : state.pinned || near;
}
