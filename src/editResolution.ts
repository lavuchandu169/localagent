export type OldStringReplaceResult =
  | { ok: true; newContent: string }
  | { ok: false; error: string };

function countOccurrences(content: string, needle: string): number {
  let count = 0;
  let fromIndex = 0;
  while (true) {
    const idx = content.indexOf(needle, fromIndex);
    if (idx === -1) break;
    count++;
    fromIndex = idx + needle.length;
  }
  return count;
}

const MAX_HINT_CHARS = 600;

/**
 * When old_string is missing only because of spacing or line breaks (a small
 * model writes a function on one line that the file has on three), returns
 * the text the file really has. Only a single match counts: with two, the
 * hint would be a guess.
 */
export function findWithDifferentWhitespace(content: string, oldString: string): string | null {
  const words = oldString.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const pattern = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
  const matches = [...content.matchAll(pattern)];
  if (matches.length !== 1) return null;
  const found = matches[0]?.[0] ?? "";
  if (!found) return null;
  return found.length > MAX_HINT_CHARS ? null : found;
}

export function applyOldStringReplace(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): OldStringReplaceResult {
  if (oldString === "") {
    return { ok: false, error: "old_string must not be empty." };
  }

  const occurrences = countOccurrences(content, oldString);
  if (occurrences === 0) {
    // A small model often escapes its text twice: a literal \" for a quote, a literal \n for a line break. If the file
    // has the text without the extra escapes, that was the mistake, and the same repair applies to new_string.
    const plain = unescapeModelText(oldString);
    if (plain !== oldString && countOccurrences(content, plain) > 0) return applyOldStringReplace(content, plain, unescapeModelText(newString), replaceAll);
    const actual = findWithDifferentWhitespace(content, oldString);
    if (actual !== null) {
      return {
        ok: false,
        error: `old_string was not found in the file exactly as written: the file has the same text with different spacing or line breaks. Use this exact text as old_string:\n${actual}`,
      };
    }
    return { ok: false, error: "old_string was not found in the file." };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      ok: false,
      error: `old_string matched ${occurrences} locations in the file — it must be unique, or pass replace_all: true to replace all of them.`,
    };
  }

  // Security audit finding (code-review-and-quality pass): content.replace(oldString, newString)
  // interprets special $-replacement-pattern sequences in newString ($$, $&,
  // $`, $', $1..) even though oldString is a plain string, not a RegExp —
  // per String.prototype.replace()'s own documented behavior, that
  // interpretation always applies to the second argument. A model-issued
  // edit whose replacement text happens to contain one of these sequences
  // (shell $$, jQuery $', etc.) would have it silently mangled instead of
  // inserted literally. split(oldString).join(newString) never interprets
  // any pattern in its second argument, and correctly handles exactly one
  // occurrence the same way a true single-replace would (by this point
  // either occurrences === 1, or replaceAll is true — both are correct with
  // this single implementation, so there is no need for the two branches
  // split/join already replaced to keep as a ternary).
  const newContent = content.split(oldString).join(newString);
  return { ok: true, newContent };
}

/**
 * A small model sometimes writes a whole file as ONE line with the two characters backslash and "n"
 * where each line break belongs (it escapes the text twice). Written as it is, a source file
 * becomes one line of invalid code. A real file has line breaks, so text with none and with
 * several literal "\n" sequences is read as double-escaped, and the sequences become real breaks.
 * Text that already has a line break, or that has fewer than three, is never changed.
 */
export function repairDoubleEscapedNewlines(content: string): string {
  if (content.includes("\n")) return content;
  if ((content.match(/\\n/g) ?? []).length < 3) return content;
  return content.replace(/\\([nt"])/g, (_m, ch: string) => (ch === "n" ? "\n" : ch === "t" ? "\t" : '"'));
}

/** The text with a literal backslash-quote, backslash-n and backslash-t turned into the quote, the line break and the tab. */
export function unescapeModelText(text: string): string {
  return text.replace(/\\([nt"])/g, (_m, ch: string) => (ch === "n" ? "\n" : ch === "t" ? "\t" : '"'));
}
