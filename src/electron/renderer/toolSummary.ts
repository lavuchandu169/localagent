const MAX_DETAIL_CHARS = 90;

/** Words for each tool: how it reads while it runs, and once it is done. */
const PHRASES: Record<string, { running: string; done: string; field: string }> = {
  read_file: { running: "Reading", done: "Read", field: "path" },
  list_directory: { running: "Listing", done: "Listed", field: "path" },
  find_files: { running: "Finding files", done: "Found files", field: "pattern" },
  grep: { running: "Searching for", done: "Searched for", field: "pattern" },
  edit_file: { running: "Editing", done: "Edited", field: "path" },
  delete_file: { running: "Deleting", done: "Deleted", field: "path" },
  run_command: { running: "Running", done: "Ran", field: "command" },
  fetch_url: { running: "Fetching", done: "Fetched", field: "url" },
  web_search: { running: "Searching the web for", done: "Searched the web for", field: "query" },
  delegate_task: { running: "Researching", done: "Researched", field: "task" },
  delegate_tasks: { running: "Researching in parallel", done: "Researched in parallel", field: "tasks" },
  delegate_work: { running: "Handing off", done: "Handed off", field: "task" },
  remember: { running: "Remembering", done: "Remembered", field: "fact" },
};

/** Invisible and direction-changing characters (Unicode format characters, and the line and paragraph separators). */
const HIDDEN_CHARACTERS = /[\p{Cf}\u2028\u2029]/gu;

/** True when the text holds a character that does not show, or that changes the order text is drawn in. */
export function containsHiddenCharacters(text: string): boolean {
  return new RegExp(HIDDEN_CHARACTERS.source, "u").test(text);
}

/**
 * Shows each hidden character as its code, for example \u202E, so that what
 * is on screen is what is in the call. Without this, a right-to-left override
 * can make a command read in a different order than it runs.
 */
export function makeHiddenCharactersVisible(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code > 0xffff ? `\\u{${code.toString(16).toUpperCase()}}` : `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
  });
}

function shorten(text: string): string {
  const oneLine = makeHiddenCharactersVisible(text).replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_DETAIL_CHARS ? `${oneLine.slice(0, MAX_DETAIL_CHARS - 1)}…` : oneLine;
}

/**
 * A short, readable title for a tool call ("Reading src/math.js", then
 * "Read src/math.js" once it is done). A tool this app does not know, such
 * as one from an MCP server, keeps its own name with its arguments.
 */
export function summarizeToolCall(name: string, args: Record<string, unknown>, done: boolean): string {
  if (name === "load_skill") {
    const label = typeof args.name === "string" && args.name.trim() ? shorten(args.name) : typeof args.id === "string" ? shorten(args.id) : "";
    if (args.id === "project-instructions") return `${done ? "Using" : "Reading"} the project instructions${label ? ` in ${label}` : ""}`;
    return `${done ? "Loaded" : "Loading"} the skill${label ? ` ${label}` : ""}`;
  }
  const phrase = PHRASES[name];
  if (phrase) {
    const value = args[phrase.field];
    let detail = typeof value === "string" && value.trim() ? shorten(value) : "";
    if (name === "delegate_tasks" && Array.isArray(value)) detail = `${value.length} ${value.length === 1 ? "question" : "questions"}`;
    if (name === "list_directory" && (detail === "" || detail === "." || detail === "./")) detail = "the workspace folder";
    const verb = done ? phrase.done : phrase.running;
    return detail ? `${verb} ${detail}` : verb;
  }
  let json = "";
  try {
    json = JSON.stringify(args);
  } catch {
    json = "";
  }
  return json && json !== "{}" ? shorten(`${name}(${json})`) : name;
}

/**
 * The whole call, never shortened: the tool name and every argument as
 * indented JSON. An approval prompt shows this, because the short title above
 * cuts long text and joins lines, and a person who approves a command must be
 * able to read all of it.
 */
export function fullCallText(name: string, args: Record<string, unknown>): string {
  let json: string;
  try {
    json = JSON.stringify(args, null, 2) ?? "{}";
  } catch {
    json = "(the arguments could not be shown)";
  }
  return `${makeHiddenCharactersVisible(name)}\n${makeHiddenCharactersVisible(json)}`;
}

/** The words for the approval card of a skill or a project instructions file. */
export interface SkillApprovalText {
  intro: string;
  /** Every other field the agent acts on, in plain words: the id, what makes it run, what it replaces. */
  details: string[];
  /** The whole file text, never shortened: what the person approves is what the model will follow. */
  body: string;
  question: string;
  approveLabel: string;
  denyLabel: string;
}

/** Plain-language text for the card that asks whether to use a project's instructions file or skill. Returns null when the call is not one. */
export function describeSkillApproval(name: string, args: Record<string, unknown>): SkillApprovalText | null {
  if (name !== "load_skill" || typeof args.body !== "string") return null;
  const file = typeof args.name === "string" && args.name.trim() ? makeHiddenCharactersVisible(args.name.trim()) : "a file";
  const body = makeHiddenCharactersVisible(args.body);
  const details: string[] = [];
  if (typeof args.id === "string" && args.id !== "project-instructions") details.push(`Skill id: ${makeHiddenCharactersVisible(args.id)}`);
  if (typeof args.description === "string" && args.description.trim()) details.push(`Description: ${makeHiddenCharactersVisible(shorten(args.description))}`);
  if (Array.isArray(args.triggers) && args.triggers.length > 0) details.push(`Runs when the task mentions: ${args.triggers.map((t) => makeHiddenCharactersVisible(String(t))).join(", ")}`);
  if (args.overridesBuiltin === true) details.push(`This replaces the built-in skill with the same id${typeof args.id === "string" ? ` (${makeHiddenCharactersVisible(args.id)})` : ""}.`);
  if (args.id === "project-instructions") {
    return {
      details,
      intro: `This project has instructions in ${file}. If you use them, the model follows them for this whole session. Use them only if you trust this project.`,
      body,
      question: "Use these instructions?",
      approveLabel: "Use them",
      denyLabel: "Skip",
    };
  }
  return {
    details,
    intro: `This project has a skill called ${file}. If you use it, the model can follow it when it fits the task. Use it only if you trust this project.`,
    body,
    question: "Use this skill?",
    approveLabel: "Use it",
    denyLabel: "Skip",
  };
}
