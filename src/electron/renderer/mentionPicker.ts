import { activeMention, applyMention, rankPaths, type ActiveMention } from "../../mentions.js";

/** The next highlighted row after an arrow key. It wraps at both ends. */
export function moveSelection(current: number, count: number, key: "ArrowDown" | "ArrowUp"): number {
  if (count <= 0) return 0;
  return key === "ArrowDown" ? (current + 1) % count : (current - 1 + count) % count;
}

/** How long the file list is reused before it is read again. */
const FILE_LIST_MAX_AGE_MS = 15_000;

export interface MentionPickerDeps {
  input: HTMLTextAreaElement;
  list: HTMLElement;
  /** Changes with the session, so a list read for one workspace is never offered in another. Null when there is no session. */
  sessionKey: () => string | null;
  loadFiles: () => Promise<string[]>;
  /** Called after the text changed because a file was chosen, so the draft and the cost estimate update. */
  onTextChanged: () => void;
}

export interface MentionPicker {
  /** Returns true when the key was used by the open list. */
  handleKeydown(e: KeyboardEvent): boolean;
  refresh(): void;
  close(): void;
  isOpen(): boolean;
}

/** The "@" list under the task box: type "@" and a few letters, pick a file with the arrow keys and Enter or Tab (or the mouse). */
export function createMentionPicker(deps: MentionPickerDeps): MentionPicker {
  const { input, list } = deps;
  let cache: { key: string; at: number; files: string[] } | null = null;
  let shown: string[] = [];
  let mention: ActiveMention | null = null;
  let selected = 0;
  let lastQuery: string | null = null;
  let request = 0;

  // One read at a time per session: a key pressed while a read is still running waits for that
  // read, and does not start another walk of the folder.
  let inFlight: { key: string; promise: Promise<string[]> } | null = null;

  async function files(): Promise<string[]> {
    const key = deps.sessionKey();
    if (key === null) return [];
    if (cache && cache.key === key && Date.now() - cache.at < FILE_LIST_MAX_AGE_MS) return cache.files;
    if (inFlight && inFlight.key === key) return inFlight.promise;
    const promise = deps.loadFiles().then((loaded) => {
      cache = { key, at: Date.now(), files: loaded };
      return loaded;
    });
    const mine = { key, promise };
    inFlight = mine;
    const clear = () => {
      if (inFlight === mine) inFlight = null;
    };
    promise.then(clear, clear);
    return promise;
  }

  function close(): void {
    request++;
    shown = [];
    mention = null;
    lastQuery = null;
    list.hidden = true;
    list.replaceChildren();
    input.removeAttribute("aria-activedescendant");
    input.removeAttribute("aria-controls");
  }

  function highlight(): void {
    for (const [i, row] of Array.from(list.children).entries()) {
      const on = i === selected;
      row.setAttribute("aria-selected", String(on));
      row.classList.toggle("selected", on);
      if (on) {
        input.setAttribute("aria-activedescendant", row.id);
        row.scrollIntoView?.({ block: "nearest" });
      }
    }
  }

  function render(): void {
    list.replaceChildren();
    for (const [i, filePath] of shown.entries()) {
      const row = document.createElement("div");
      row.id = `mention-option-${i}`;
      row.setAttribute("role", "option");
      row.className = "mention-option";
      const slash = filePath.lastIndexOf("/");
      const name = document.createElement("span");
      name.className = "mention-name";
      name.textContent = filePath.slice(slash + 1);
      row.appendChild(name);
      if (slash >= 0) {
        const dir = document.createElement("span");
        dir.className = "mention-dir";
        dir.textContent = filePath.slice(0, slash);
        row.appendChild(dir);
      }
      // mousedown, not click: a click would first take the focus away from the text box.
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        choose(i);
      });
      list.appendChild(row);
    }
    list.hidden = shown.length === 0;
    input.setAttribute("aria-controls", list.id);
    highlight();
  }

  function choose(index: number): void {
    const filePath = shown[index];
    if (!mention || filePath === undefined) return;
    const result = applyMention(input.value, mention, filePath);
    input.value = result.text;
    input.setSelectionRange(result.caret, result.caret);
    close();
    deps.onTextChanged();
  }

  function refresh(): void {
    const found = activeMention(input.value, input.selectionStart ?? input.value.length);
    if (!found) {
      close();
      return;
    }
    const mine = ++request;
    void files()
      .then((all) => {
        if (mine !== request) return; // The person kept typing; a newer refresh owns the list.
        const ranked = rankPaths(found.query, all);
        mention = found;
        if (found.query !== lastQuery) selected = 0;
        lastQuery = found.query;
        shown = ranked;
        selected = Math.min(selected, Math.max(0, shown.length - 1));
        if (shown.length === 0) {
          list.hidden = true;
          list.replaceChildren();
          input.removeAttribute("aria-activedescendant");
          return;
        }
        render();
      })
      .catch(() => {
        if (mine === request) close();
      });
  }

  function handleKeydown(e: KeyboardEvent): boolean {
    if (list.hidden || shown.length === 0 || e.isComposing) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      selected = moveSelection(selected, shown.length, e.key);
      highlight();
    } else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      choose(selected);
    } else if (e.key === "Escape") {
      close();
    } else {
      return false;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    return true;
  }

  return { handleKeydown, refresh, close, isOpen: () => !list.hidden };
}
