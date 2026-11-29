// src/electron/renderer/overlayPanel.ts
// Shared open/close animation for every full-screen overlay panel (About,
// Settings, MCP servers, Keys, Fallback, command palette) — see the
// `.closing` rules in styles.css for the actual animation. Kept as its own
// leaf module rather than a renderer.ts export: freellmapiPanel.ts and
// freellmapiFallbackPanel.ts need it too, and renderer.ts is what imports
// them, so a renderer.ts export would be a circular import.

// Covers the 140ms CSS closing animation plus slack, and is also what
// fires when prefers-reduced-motion disables that animation outright (the
// CSS rule removes the animation, so `animationend` never fires on its
// own) — either way, the panel must still actually close.
const CLOSE_ANIMATION_FALLBACK_MS = 200;

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/** The controls inside `root` that Tab can reach, in order. */
export function focusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => !(el as HTMLButtonElement).disabled && el.getAttribute("tabindex") !== "-1" && !el.closest("[hidden]") && el.getAttribute("aria-hidden") !== "true"
  );
}

/**
 * Where Tab should go instead of leaving a dialog: from the last control forward to the first,
 * from the first control backward to the last, and into the dialog from anywhere outside it.
 * Returns null when the browser's own Tab step already stays inside.
 */
export function wrapFocusTarget(controls: HTMLElement[], active: Element | null, backwards: boolean): HTMLElement | null {
  if (controls.length === 0) return null;
  const index = active ? controls.indexOf(active as HTMLElement) : -1;
  if (index === -1) return backwards ? controls[controls.length - 1]! : controls[0]!;
  if (backwards && index === 0) return controls[controls.length - 1]!;
  if (!backwards && index === controls.length - 1) return controls[0]!;
  return null;
}

/** The control to focus when a dialog opens: the first one that is not the close button, or the close button when it is the only one. */
export function initialFocusTarget(controls: HTMLElement[]): HTMLElement | null {
  return controls.find((el) => !el.classList.contains("modal-close-x")) ?? controls[0] ?? null;
}

const openState = new WeakMap<HTMLElement, { opener: Element | null; onKeydown: (e: KeyboardEvent) => void }>();

export function openOverlayPanel(panel: HTMLElement): void {
  panel.classList.remove("closing");
  const wasHidden = panel.hidden;
  panel.hidden = false;
  if (!wasHidden && openState.has(panel)) return; // already open: keep the first opener
  // A dialog that does not hold focus lets Tab wander into the page behind it. Keep Tab inside, move
  // focus in when it opens, and give focus back to whatever opened it when it closes.
  const doc = panel.ownerDocument;
  const opener = doc.activeElement;
  const onKeydown = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const target = wrapFocusTarget(focusableElements(panel), doc.activeElement, e.shiftKey);
    if (target) {
      e.preventDefault();
      target.focus();
    }
  };
  panel.addEventListener("keydown", onKeydown);
  openState.set(panel, { opener, onKeydown });
  if (!panel.contains(doc.activeElement)) initialFocusTarget(focusableElements(panel))?.focus();
}

/** Plays the panel's closing animation, then sets `hidden` once it ends
 * (or after a fallback timeout — see CLOSE_ANIMATION_FALLBACK_MS). Safe to
 * call on an already-hidden panel. */
export function closeOverlayPanel(panel: HTMLElement): void {
  if (panel.hidden) return;
  panel.classList.add("closing");
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    panel.hidden = true;
    panel.classList.remove("closing");
    const state = openState.get(panel);
    if (state) {
      panel.removeEventListener("keydown", state.onKeydown);
      openState.delete(panel);
      // Give focus back to the control that opened the dialog, unless focus already went somewhere useful.
      const doc = panel.ownerDocument;
      const focusLost = !doc.activeElement || doc.activeElement === doc.body || panel.contains(doc.activeElement);
      const opener = state.opener as HTMLElement | null;
      if (focusLost && opener && typeof opener.focus === "function" && doc.contains(opener)) opener.focus();
    }
  };
  panel.addEventListener("animationend", finish, { once: true });
  setTimeout(finish, CLOSE_ANIMATION_FALLBACK_MS);
}
