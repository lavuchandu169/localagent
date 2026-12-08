import { extractFilenameCandidates } from "./filenameCandidates.js";

/** One numbered step of a task that names files, such as "2) Add a check to test/math.test.js". */
export interface TaskStep {
  number: number;
  text: string;
  files: string[];
}

const CHANGE_VERB = /\b(add|create|write|update|modify|change|edit|fix|implement|rename|remove|delete|refactor|replace|generate|make|extend)\b/i;

/** A name from a task that looks like a real file, not "e.g." or a version number. */
function looksLikeFile(candidate: string): boolean {
  if (/^(e\.g|i\.e|etc)$/i.test(candidate)) return false;
  const ext = candidate.slice(candidate.lastIndexOf(".") + 1);
  return candidate.includes("/") || ext.length >= 2;
}

function normalize(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * The numbered steps of a task ("1) ... 2) ... 3) ..." or "1. ... 2. ..."), or [] when the task
 * has fewer than two. The numbers must run 1, 2, 3 in order, so a version number or a price in
 * the text does not look like a step.
 */
export function numberedSteps(task: string): TaskStep[] {
  const marker = /(?:^|\s)\(?(\d{1,2})[.)]\s+/g;
  const hits: { number: number; start: number; end: number }[] = [];
  for (const m of task.matchAll(marker)) {
    if (Number(m[1]) === hits.length + 1) hits.push({ number: Number(m[1]), start: m.index!, end: m.index! + m[0].length });
  }
  if (hits.length < 2) return [];
  return hits.map((h, i) => {
    const text = task.slice(h.end, i + 1 < hits.length ? hits[i + 1]!.start : undefined).trim();
    return { number: h.number, text, files: extractFilenameCandidates(text).filter(looksLikeFile) };
  });
}

/**
 * The steps that ask for a change to a named file, when none of the files they name was changed.
 * A step that names two files counts as done when either was changed: this check only catches a
 * step that was skipped entirely, and never second-guesses a step that was started.
 */
export function unfinishedSteps(task: string, changed: ReadonlySet<string>): TaskStep[] {
  const done = [...changed].map(normalize);
  return numberedSteps(task).filter((step) => {
    if (step.files.length === 0 || !CHANGE_VERB.test(step.text)) return false;
    return !step.files.some((f) => done.some((d) => d === normalize(f) || d.endsWith(`/${normalize(f)}`)));
  });
}

export function unfinishedStepsNudge(steps: readonly TaskStep[]): string {
  const list = steps.map((s) => `step ${s.number} (${s.files.join(", ")})`).join("; ");
  return `You are not done. The task has ${steps.length === 1 ? "a step" : "steps"} that no file change covers yet: ${list}. Do ${steps.length === 1 ? "it" : "them"} now with edit_file, one file at a time. Then give your answer.`;
}
