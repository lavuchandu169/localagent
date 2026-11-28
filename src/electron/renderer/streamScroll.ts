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
