/**
 * The "Rate on Microsoft Store" button.
 *
 * The button shows only in the Microsoft Store build (the Store is the only
 * place a rating can be left), and it only opens the Store's own review page
 * for this app. It never pops up and never asks. The address is a fixed
 * constant here in the main process: the screen can ask for "rate", but it
 * cannot choose what opens, so this adds no new way to open an arbitrary
 * link (see externalUrl.ts, which still allows only http and https).
 */
export const STORE_PRODUCT_ID = "9PMG1W6BGZKB";
export const STORE_REVIEW_URL = `ms-windows-store://review/?ProductId=${STORE_PRODUCT_ID}`;

/** True only inside a Microsoft Store package. Electron sets process.windowsStore to true there. */
export function canRateOnStore(state: { windowsStore?: boolean }): boolean {
  return state.windowsStore === true;
}
