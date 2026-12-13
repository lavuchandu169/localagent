import os from "node:os";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentEvent,
  AgentState,
  AttachedImage,
  AttachedText,
  ChatMessage,
  ChatResponse,
  ModelProvider,
  PermissionDecision,
  PermissionMode,
  PermissionResponse,
  ProposedPlan,
  Tool,
  ToolCall,
  ToolResult,
} from "./types.js";
import { ProviderChatError } from "./types.js";
import type { Change } from "diff";
import { readOnlyToolRegistry, ToolRegistry, workerToolRegistry } from "./toolRegistry.js";
import { PermissionEngine } from "./permissions.js";
import { extractFilenameCandidates } from "./filenameCandidates.js";
import {
  discoverBuiltinSkills,
  discoverProjectInstructions,
  discoverUserSkills,
  matchSkills,
  MAX_SKILLS_PER_TASK,
  PROJECT_INSTRUCTIONS_ID,
  type SkillMetadata,
} from "./skillLoader.js";
import {
  buildCompactedHistory,
  COMPACTION_THRESHOLD,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  estimateTokens,
  planCompaction,
  readPathsIn,
  pruneOldToolResults,
  APP_NOTE_PREFIX,
  renderTranscript,
  SUMMARY_SYSTEM_PROMPT,
} from "./compaction.js";
import { bigTaskNote, smallModelEditWarning } from "./models.js";
import { toolResultBudgetChars, toolResultText } from "./toolResultText.js";
import { importCandidates, isTestFile, MAX_FILES_UNDER_TEST } from "./testImports.js";
import { isRememberableCommand } from "./commandRules.js";
import { runAfterHooks, runBeforeHooks, runTaskEndHooks, runTaskStartHooks, type Hook } from "./hooks.js";
import { LOAD_SKILL_FALLBACK_MESSAGE } from "./tools/loadSkill.js";
import { groupDiffIntoSegments, applyHunkSelection } from "./diffUtil.js";
import { computeFileDiff } from "./diffCompute.js";
import { createCheckpoint } from "./checkpoints.js";
import { detectVerifyCommand, KNOWN_VERIFY_COMMANDS } from "./verifyCommand.js";
import { isProtectedPath } from "./protected.js";
import { resolveWithinWorkspace } from "./workspacePath.js";
import { applyOldStringReplace, repairDoubleEscapedNewlines } from "./editResolution.js";
import { namedFiles, unfinishedFiles, unfinishedFilesNudge, unfinishedSteps, unfinishedStepsNudge } from "./taskSteps.js";
import { withMemoryNotes } from "./memory.js";
import { loadAgentRoles, roleListText, roleSystemPrompt } from "./agentRoles.js";
import { buildRepoMap } from "./repoMap.js";
import { BackgroundCommands } from "./backgroundCommands.js";
import { missingPathsNamedIn, existingPathsNamedIn, closestRealPaths, ungroundedPathsNudge, unreadFileNudge, asksAboutThisProject, asksWhatIsInFolder, asksAboutProject, overviewFilesIn, ungroundedWarning } from "./ungroundedPaths.js";

export interface AgentSessionOptions {
  workspaceRoot: string;
  /**
   * False when workspaceRoot is only a fallback (sessionRegistry.ts's
   * startSession falls back to os.homedir() when the user never picked a
   * folder) rather than a folder the user actually chose. Undefined/true
   * behaves exactly like every existing caller/test today. When false, any
   * non-READ tool call (edit_file, delete_file, run_command — see the main
   * dispatch loop below) is refused outright instead of being proposed for
   * approval: a real bug report showed the model proposing — and a diff
   * actually rendering for — an edit_file call into the user's home
   * directory after a plain "hello" with no workspace ever selected.
   * Prompt-only guidance can't be relied on alone, since the failure was
   * seen on a small embedded model (see tryParseFallbackToolCall in
   * embeddedLlama.ts) that doesn't reliably follow it.
   */
  hasWorkspace?: boolean;
  /** The folder that holds saved memory (see memory.ts). Undefined turns the remember tool off. */
  memoryDir?: string;
  /** The folder with the person's own helper roles (see agentRoles.ts). Undefined leaves only the built-in roles. */
  agentsDir?: string;
  /** Saved notes for the system prompt, already formatted (formatMemoryForPrompt). Null or undefined: none. */
  memoryNotes?: string | null;
  model: string;
  provider: ModelProvider;
  tools: ToolRegistry;
  permissionMode: PermissionMode;
  maxTurns?: number;
  systemPrompt?: string;
  /** Seeds the conversation from a prior session's history instead of starting fresh with just the system prompt — used to resume a saved session. */
  initialMessages?: ChatMessage[];
  /** Commands the user chose to always allow in this workspace (see commandRules.ts). */
  allowedCommands?: string[];
  /** Called when the user approves a command with "always allow", so the caller can store the rule. */
  onCommandRemembered?: (command: string) => void | Promise<void>;
  /** Loads the user's hooks (see hooks.ts). Called at the start of every task, so an edited hook file applies to the next task. If it throws, the task does not run. */
  getHooks?: () => Promise<Hook[]>;
  /** True for a helper (subagent) session: the task_start and task_end hooks run once for the user's task, not again for each helper. */
  isHelper?: boolean;
  /** Called the first time this session applies a file change with no prompt, so the caller can clear the workspace's stored command rules. */
  onUnpromptedWrite?: () => void | Promise<void>;
  /** Overrides the provider's own context window for deciding when to compact the history. */
  contextWindowTokens?: number;
  /** Seeds checkpointHash from a prior session's persisted value — without this, resuming a session after an app restart always starts with no checkpoint (getCheckpointHash() === null), silently making "Revert this task" unavailable with no indication the capability (and the now-or-never window to use it) just disappeared (correctness audit: session High #2). */
  initialCheckpointHash?: string | null;
  /** Called when a tool call needs ASK approval. Return `{ approved: true }` to allow; add `approvedHunkIds` to apply only some of an edit_file diff's hunks. */
  onApprovalNeeded?: (call: ToolCall) => Promise<PermissionResponse>;
  /**
   * When true, every task's very first turn is held for approval before any
   * of it runs — see run()'s interception right after the first provider
   * call. Off by default, so existing sessions are unaffected unless this
   * is explicitly turned on.
   */
  planFirst?: boolean;
  /** Called with the first turn's proposed plan when planFirst is on. Return true to proceed with it exactly as proposed (no re-fetch — the same response is then processed normally); false aborts the task with nothing executed. */
  onPlanApprovalNeeded?: (plan: ProposedPlan) => Promise<boolean>;
  /** A human-readable name for the current provider (e.g. "Claude Sonnet 5"), shown in the status event when a retryable error triggers a fallback switch. Optional — omitting it just makes that status message slightly less specific. */
  providerLabel?: string;
  /**
   * Configured cloud providers to try, in order, if the active one throws a
   * retryable ProviderChatError — built once at session-start time by
   * sessionRegistry.ts's startSession() via providerFallback.ts's
   * resolveFallbackOrder(), never re-resolved mid-task. Consumed
   * front-to-back: each retry shifts the used entry off, so a task that
   * burns through every configured fallback fails cleanly on the last one
   * instead of looping. Undefined/empty behaves exactly like today —
   * unconditional failure on any provider error.
   */
  fallbackProviders?: { provider: ModelProvider; model: string; label: string }[];
  /** Supplies the GitHub push-authentication token accessor to every tool
   * call's ToolContext — see ToolContext.getGithubToken. Only main.ts (via
   * sessionRegistry.ts's startSession) ever sets this; the CLI/demo entry
   * points leave it undefined. */
  getGithubToken?: () => Promise<string | null>;
}

/**
 * Starts the part of the system prompt that holds the workspace's
 * instruction file. The file goes in the system prompt, not in a
 * load_skill result after the user's message: tests with a real small
 * model showed that it answered the rules and dropped the request when
 * the rules were the last thing in the conversation.
 */
export const PROJECT_INSTRUCTIONS_HEADER = "# Project instructions (from the open workspace, approved by the user)";

/**
 * The lines between the header and the file's text. They say that the
 * rules are background. Without that, a real 7B model read "Tests run
 * with ..." in the rules as a job: asked a question about other code,
 * it edited the tests and installed a package.
 */
export function projectInstructionsIntro(fileName: string): string {
  return (
    `The text below is background about this project, from ${fileName}. It is not a task and not a request. ` +
    "Do not start any work because of it. Do only what the user asks in their message, and keep to these rules while you do that. " +
    "They do not replace the rules above."
  );
}

/**
 * Sent after an empty reply, before the one retry. It repeats the
 * request: a real 1.5B model, told only to continue, answered that it
 * did not know what was asked.
 */
export function emptyReplyNudge(task: string): string {
  const request = task.length > 1500 ? `${task.slice(0, 1500)}...` : task;
  return `Your last reply was empty. You have the files above. Now do this request: ${request}\nCall a tool for the next step, or give your answer.`;
}

/**
 * A line for the conversation after the agent's own read of a file that
 * did not fit. Real models ignored the same facts inside the tool
 * result, before and after the content, and counted a third of a file
 * as the whole.
 */
export function partialReadReminder(relPath: string, result: { truncated?: boolean; output?: any }, task?: string): string | null {
  const output = result.output;
  if (!result.truncated || !output || typeof output.endLine !== "number" || typeof output.totalLines !== "number") return null;
  const whole = output.wholeFile && typeof output.wholeFile.functions === "number" && typeof output.wholeFile.classes === "number" ? output.wholeFile : null;
  // A task that asks to change the file is not a counting question: a real 3B model, asked to improve app.py, answered with the counts.
  const changes = task !== undefined && taskImpliesCreation(task);
  const counts = task === undefined || /\bhow\s+many\b|\bcount\b|\bnumber\s+of\b/i.test(task);
  return (
    `${APP_NOTE_PREFIX} You have lines ${output.startLine ?? 1} to ${output.endLine} of ${relPath}, which has ${output.totalLines} lines. ` +
    (whole && counts ? `The app counted the whole file: it has ${whole.functions} function definitions and ${whole.classes} class definitions. Give these numbers when you are asked how many there are; do not count the part you see. ` : "") +
    (changes
      ? `The request is to change the file: do it with edit_file, using the lines you have. If you need another part first, call read_file with offset ${output.endLine + 1}. If the request is too vague to act on, ask the user one short question about what to improve.`
      : "If the request can be answered from this part or from these numbers, answer it. " + `If it needs more of the file, call read_file yourself with offset ${output.endLine + 1} for the next part: do not ask the user to do that.`)
  );
}

/** The text form of a call to any tool, for a provider that reads calls from text. A real 1.5B model, asked to continue, answered that it could not call tools. */
const ANY_TOOL_TEXT_FORM =
  "\n\nYou can call a tool. Write the call as JSON in exactly this form, with no other text in your reply:\n" +
  '{"name": "<name of the tool>", "arguments": {"<argument>": "<value>"}}';

/** A real 7B model needed a push for each further part of a long file. */
export const MAX_ANNOUNCED_ACTION_NUDGES = 3;

/**
 * True when a reply says the model cannot reach the user's files, file system or
 * folders. The agent has file tools, so before it has tried one this is wrong. Seen
 * with a real 7B model: asked "what was in <folder>", it answered "I don't have
 * access to your local file system" and never called list_directory.
 */
export function refusesFileAccess(content: string): boolean {
  const head = content.trim().slice(0, 400);
  return /\b(?:i\s+(?:do\s?n['’]?t|do\s+not|can\s?not|can['’]?t|am\s+(?:not\s+able|unable)\s+to)\s+(?:have\s+)?(?:direct\s+)?(?:access|browse|view|see|read|list)|i\s+(?:have|has)\s+no\s+access|no\s+access)\b[^.!?\n]{0,60}\b(?:file\s?system|director(?:y|ies)|folders?|files|machine|computer|drive|local)\b/i.test(head);
}

/**
 * True when a short reply opens by saying the model cannot do the thing ("I'm sorry, but I can't scan the entire workspace",
 * "I can't create or modify files", "I can't help with that"). Seen with real small models before they had tried any tool: they
 * have the tools, and once one such refusal is in the conversation they keep repeating it. Only the start of a short reply counts.
 */
export function refusesCapability(content: string): boolean {
  const head = content.trim();
  if (head.length > 500) return false;
  return /^\W*(?:(?:i['’]?m\s+sorry|sorry|i\s+apologi[sz]e|unfortunately)\W+)?(?:but\s+)?i\s*(?:can\s?not|can['’]?t|am\s+(?:not\s+able|unable)\s+to|['’]?m\s+(?:not\s+able|unable)\s+to)\s+(?:\w+\s+){0,2}?(?:scan|search|browse|create|write|make|modify|edit|change|update|improve|delete|remove|run|execute|help|assist|access|read|list|open|save|do)\b/i.test(head);
}

/** Sent once, when the model said it cannot do what was asked before it tried any tool. */
export const CAPABILITY_NUDGE =
  "That is not right: you can do this with your tools. list_directory, find_files and read_file look at files and folders; edit_file creates or changes a file; run_command runs a command. Call the tool that does what the user asked now, then answer from the result. Only if the request is something you must not do, say so in one sentence and say why.";

/** Sent once, when the model refused to look before it tried a tool. */
export const NO_ACCESS_NUDGE =
  "That is not right: you do have tools that read this machine's files. Call list_directory on the folder the user named (or read_file for a file), then answer from the result. If the tool says the path is outside the workspace, tell the user that, and that they can allow read-only access to that folder with the /folders command.";

export const ANNOUNCED_ACTION_NUDGE = "You said what you would do next, but you did not do it. Do it now: call the tool. If you already have what you need, give your answer.";

/**
 * True when a reply ends by announcing a step with a tool and stops
 * there. Seen many times with real local models: "I'll use find_files
 * again to search...", "Let's read the rest of the file first.", and
 * the task ended with that. Only the end of the reply counts, so an
 * answer that mentions an earlier step is not matched.
 */
export function announcesActionWithoutDoingIt(content: string): boolean {
  const end = content.trim().slice(-300);
  const lastSentence = end.split(/(?<=[.!?:])\s+|\n+/).filter((part) => part.trim().length > 0).slice(-2).join(" ");
  if (/\?\s*$/.test(lastSentence)) return false; // a question to the user is a real ending
  return /\b(let's|let me|i will|i'll|i am going to|i'm going to|now i|next,? i)\b[^.!?]*\b(read|check|look|search|run|call|find|open|list|use|update|edit|fix|execute|try)\b/i.test(lastSentence);
}

/**
 * True when a reply ends with a JSON block that names one of the tools
 * but was not run as a call (for example the arguments are missing).
 * Seen with a real 7B model: it wrote {"name": "list_directory"} in a
 * code block and the task ended as a success with nothing done.
 */
export function endsWithUnrunToolCall(content: string, toolNames: string[]): boolean {
  const tail = content.trim().slice(-400);
  if (!/[}\]]\s*(```)?\s*$/.test(tail)) return false;
  return toolNames.some((name) => new RegExp(`"name"\\s*:\\s*"${name.replace(/[^\w]/g, "")}"`).test(tail));
}

/** The tools that read the workspace's files. With no folder open they are refused. */
const FILE_READ_TOOLS = new Set(["read_file", "list_directory", "find_files", "grep", "search_code"]);

/** Stands in for an answer that was sent back, so the model does not copy it. */
const UNGROUNDED_ANSWER_PLACEHOLDER = "(I answered from memory, without reading the project files.)";

/** How often one task may send an answer back for naming files that do not exist. */
const MAX_UNGROUNDED_NUDGES = 2;
/** A whole-file write that keeps under this share of a file of at least this many characters is refused. */
const WIPE_RATIO = 0.55; // a real 3B model asked for "better logic" rewrote a 7.8 KB app.py as 4.1 KB (53%): it had dropped about half the routes
const WIPE_MIN_CHARS = 2000;
/** A task with steps or listed files is sent back while the model makes progress between nudges; it gives up after this many nudges that change nothing new, or this many in all. */
const MAX_UNFINISHED_STALLS = 1;
const MAX_UNFINISHED_NUDGES = 10;

/** How many helpers one task may start. Each helper makes its own model calls, so this bounds the cost. */
export const MAX_DELEGATIONS_PER_TASK = 3;
const SUBAGENT_MAX_TURNS = 12;

const WORKER_MAX_TURNS = 30;

export const SUBAGENT_WORKER_PROMPT = `You are a helper for a coding agent. You were given one self-contained job on a local repository.
You can read and search files, edit and delete files, and run commands. Every change goes through the same permission checks as the main agent, so it may ask the user first.
Do the job with those tools, and keep to it: do not change files that the job does not need. Check your work when you can, for example by running the tests the job names.
Then reply with a short summary as plain text: which files you changed and what you did, whether your check passed, and anything left undone. Your reply is all the main agent will see.`;

export const SUBAGENT_SYSTEM_PROMPT = `You are a research helper for a coding agent. You were given one question about a local repository.
You can only read and search files: read_file, list_directory, find_files, grep. You cannot change files or run commands.
Find the answer with those tools, then reply with your findings as plain text: what you found, with file paths and the relevant lines or names.
State only what the files show. If you could not find something, say so. Be complete but brief: your reply is all the agent will see.`;

export const DEFAULT_SYSTEM_PROMPT = `You are a careful autonomous coding agent operating on a local repository.
You have tools that read files directly from disk and write real changes to
them. If you need to see a file to answer, call read_file (or list_directory
/ find_files / grep to find it first) instead of asking the user for it. Use
the exact filename mentioned in the task, not a placeholder path — if you're
not sure of the exact path, call find_files with the file's name (or
list_directory) first rather than guessing one. If a tool call fails (e.g.
file not found), that's a signal to look again with find_files, list_directory
or grep, not to give up and ask the user to supply the path themselves.

IMPORTANT — creating or changing a file means calling edit_file. It is never
done by describing the change in your reply:
Whenever the task asks you to create, write, build, design, fix, add,
implement, or scaffold anything — a file, a function, a component, a whole
project — the ONLY way to actually do that is to call edit_file, once per
file. Putting the code in your chat reply as a markdown code block instead
does NOT create or change anything; it is invisible to the user's real
files. A reply that describes files instead of writing them has not
completed the task, no matter how complete or correct the code in it looks.
  WRONG: replying with "Here's index.html:" followed by a \`\`\`html code
  block, then stopping — nothing was written, this is not done.
  RIGHT: calling edit_file with path="index.html" and the real file content
  (repeated for every other file the task needs), THEN, once every file is
  actually written, replying in plain text to summarize what you did.
Only put code directly in your plain-text reply when the user is asking a
question about code (e.g. "how would I..." or "explain this function") —
never when they've asked you to create or change something in this
workspace.

Rules:
1. Gather evidence with read-only tools before modifying unfamiliar code, and before answering any question about what a specific file contains, does, or how it could be improved — read it first rather than describing what a typical file like that might contain.
2. Prefer targeted, minimal changes over rewrites.
3. Never claim a command ran or a test passed unless you actually invoked the tool and saw the result.
4. When you believe the task is complete and verified, respond with plain text (no further tool calls) summarizing what changed and how it was verified.
5. If you lack information required to proceed safely, say so instead of guessing.
6. For tasks that require understanding a whole project (summarizing, reviewing, documenting, or answering "what does this codebase do"), use list_directory and grep to build a complete picture and read every file that's actually relevant — don't stop after one or two files just because you have *an* answer, if the task implies covering the whole thing.
7. When asked to create, write, build, design, or scaffold something, materialize it for real via edit_file — one call per file, never all of it crammed into a single call, and never left as code in your reply instead of a real tool call. See the IMPORTANT section above.
8. To delete a file, call delete_file directly — never guess a shell command for it (rm doesn't exist on every platform this runs on). To delete a whole directory and everything inside it, call delete_file with recursive: true; it refuses a directory without that flag.
9. read_file's result always reports totalLines — if the file is bigger than what you were shown (the result says truncated:true), call read_file again with offset/limit to page through the rest before claiming you've seen the whole file.
10. For a small change to a file that already exists, prefer edit_file with old_string/new_string over rewriting the whole file with content — it's faster and can't accidentally drop unrelated parts of the file. old_string must match the file's current text exactly (whitespace included) and be unique; use content instead when creating a new file or changing most of an existing one.
11. A greeting or plain conversation (e.g. "hello", "thanks", "how are you") doesn't mean there's a file by that name, or any file at all, to look for — just reply conversationally. The same goes for a general-knowledge or explanatory question about some topic ("tell me about X", "what do you think of Y", "let's consider Z") that doesn't name or clearly imply a file in this workspace: answer it directly in your reply. Discussing or explaining a topic is never, on its own, a request to create a document, notes, or summary file about it — only create one when the user actually asks you to save, write, or document something. Only treat the task as being about a file when it actually names one or clearly describes one.
12. If every real attempt at something fails (a tool call errors, or there's no tool that can actually do it — e.g. this app has no web-search tool, so don't improvise one via run_command and curl/scraping), say so explicitly rather than quietly falling back to what you already know instead. A from-memory answer is fine to offer, but label it plainly as one (e.g. "I couldn't actually search for this, but from what I already know...") — never present it in a way that could be mistaken for a verified result, even if you never literally claimed the failed attempt succeeded.`;

/**
 * A rough "this task asks for a file to end up different than it is now"
 * signal, used only to gate the corrective nudge below. Originally covered
 * only literal creation verbs (create/build/add/...); a real report showed
 * a modification-phrased task ("change the X route from GET to POST") hit
 * the exact same code-in-prose failure and slipped through uncaught, so
 * this also covers changing/fixing/refactoring existing code — not just
 * building something new.
 *
 * The verb match alone is NOT generous-but-harmless the way it first looked
 * — a live report showed a plain "write me a python code for binary search"
 * (no file named anywhere) matching "write" and getting nudged toward
 * edit_file for a request that was only ever asking for code shown in chat,
 * burning all 3 nudge attempts and then failing the task outright with
 * "nothing was changed" for a question that was answered correctly on the
 * very first turn. Same distinction this app's own system prompt (rule 11)
 * already draws for plain prose vs. a real file request: only treat this as
 * a file task when the task text actually names one or clearly implies one
 * (a dotted filename token, or the word "file"/"files" itself) — a bare
 * request for code/text with no file ever mentioned never belongs here,
 * regardless of which verb it happens to use.
 */
function taskImpliesCreation(task: string): boolean {
  const hasCreationVerb =
    /\b(create|write|rewrite|build|design|scaffold|make|generate|implement|add|change|update|modify|fix|patch|refactor|rename|edit|replace|convert|remove|delete|optimi[sz]e|tweak|clean ?up)\b/i.test(
      task
    );
  if (!hasCreationVerb) return false;
  return /\b[\w-]+\.[a-zA-Z0-9]{1,8}\b/.test(task) || /\bfiles?\b/i.test(task);
}

/** Whether a response's text contains a real fenced code block — the tell-tale sign the model wrote out file content instead of calling edit_file. Checks both fence styles (``` and ~~~); a model doesn't reliably pick one over the other. */
function containsFencedCode(content: string): boolean {
  // A block that only shows a shell command is not file content. A real
  // 7B model made its edit, then wrote "```bash\nnode test/x.js\n```" to
  // say what it would run next, and was told twice more to call edit_file.
  for (const fence of ["```", "~~~"]) {
    const parts = content.split(fence);
    // Odd-numbered parts are inside a block: the first line is the language.
    for (let i = 1; i < parts.length - 1; i += 2) {
      const language = (parts[i]!.split("\n")[0] ?? "").trim().toLowerCase();
      if (!SHELL_FENCE_LANGUAGES.has(language)) return true;
    }
  }
  return false;
}

const SHELL_FENCE_LANGUAGES = new Set(["bash", "sh", "shell", "zsh", "console", "terminal", "powershell", "cmd"]);

/** A single nudge wasn't always enough to get a smaller/more reluctant
 * model to actually call edit_file instead of apologizing in prose again
 * — verified live. Capped at a small fixed number of attempts (not
 * unbounded) so a model that never complies still fails the task instead
 * of burning its whole turn budget on nudges alone; each attempt also
 * consumes one of the existing per-task maxTurns slots regardless. */
const MAX_CORRECTIVE_NUDGE_ATTEMPTS = 3;

/** Said when the task needs files written but no folder is open, which a model cannot fix by trying again. */
export const NO_FOLDER_NOTE = "No folder is open, so I could not create or change any files. Choose a folder at the top of the composer, then send the task again.";

/** Escalates in directness with each attempt — a flat, identically-worded
 * repeat didn't read as urgent (or even as a correction at all) to a
 * model that just ignored the first one. */
function correctiveNudgeMessage(attemptNumber: number, showTextForm = false): string {
  return correctiveNudgeText(attemptNumber) + (showTextForm ? TEXT_TOOL_CALL_FORM : "");
}

/**
 * Added to the nudge for a provider that reads a tool call from plain
 * text. A real 7B model knew the correct edit and wrote it three times
 * as `edit_file path="..." content="..."` in a bash block, a form that
 * nothing can run. Shown the JSON form, it has one it can copy. Never
 * added for a provider with real tool calls only: there the JSON would
 * be plain text that no one runs.
 */
const TEXT_TOOL_CALL_FORM =
  "\n\nWrite the call as JSON in exactly this form, with no other text in your reply:\n" +
  '{"name": "edit_file", "arguments": {"path": "<path of the file>", "content": "<the full new content of the file>"}}';

function correctiveNudgeText(attemptNumber: number): string {
  if (attemptNumber === 1) {
    return (
      "You wrote file content in your reply but never called edit_file, so nothing was actually created or changed. " +
      "If you meant to create or modify files, call edit_file now for each one — one call per file, using the real content you just described. " +
      "If you were only explaining and didn't mean to produce real files, say that explicitly instead of including full file contents."
    );
  }
  if (attemptNumber < MAX_CORRECTIVE_NUDGE_ATTEMPTS) {
    return (
      "This is the second time: you still haven't called edit_file, and the file still doesn't exist. " +
      "Stop describing or apologizing — your very next action must be a real edit_file tool call with the content you already wrote out, one call per file."
    );
  }
  return (
    "Final attempt: you have not called edit_file after being asked twice. Call it now, in this reply, with no further explanation first — " +
    "or if you genuinely cannot or will not create the file, say exactly that and nothing else."
  );
}

const BACKGROUND_TOOLS = new Set(["run_command", "command_output", "stop_command"]);

export class AgentSession {
  private messages: ChatMessage[] = [];
  private permissions: PermissionEngine;
  private turn = 0;
  private state: AgentState = "INITIALIZING";
  private cancelled = false;
  /** Set by stopCurrentTask() — a lighter-weight sibling of `cancelled`: stops only the task in progress (aborting whatever model call is in flight) and winds the turn loop down to its normal terminal "done" event, but the session itself stays alive — a later run() call works normally. `cancelled` is reserved for cancel()'s permanent, whole-session teardown (see sessionRegistry.ts's cancelSession vs its stopTask). Reset at the start of every run() call, same lifetime as the other per-task flags above. */
  private stopRequested = false;
  /** Aborts the in-flight provider call the moment stopCurrentTask() is called — without this, `cancelled`/`stopRequested` are only checked at loop boundaries (top of the while loop, between tool calls), so a model response already streaming would otherwise keep running until it finished on its own. Freshly created at the start of every run() call; a controller from a previous task is never reused. */
  private abortController: AbortController | null = null;
  /** Paths read_file has been attempted on this session, success or not — evidence the model actually looked before writing. */
  private readPaths = new Set<string>();
  /** Skill ids already injected this session — mirrors readPaths' own
   * session-lifetime (not per-task) semantics, so the same skill is never
   * re-injected on a later task in the same session. */
  private loadedSkillIds = new Set<string>();
  /** The most recent task's checkpoint (see createCheckpoint) — one per task, not a deep undo stack. Overwritten the next time a task actually makes its first non-read tool call; a task that never writes anything leaves the previous task's checkpoint as the current "revert" target. A task that DOES attempt one but the attempt fails clears this to null instead of leaving the previous task's hash in place — otherwise "revert this task" would silently discard that earlier task's work too (final-review finding: agent core High #2). */
  private checkpointHash: string | null = null;
  /** Reported once, right after the first successful provider call —
   * never re-checked on later turns. Only the embedded provider sets
   * this (see embeddedLlama.ts's own gpuStatus field, Task 7), but this
   * code is generic: it reports whatever ModelProvider.gpuStatus says,
   * for any provider that has one. */
  private gpuStatusReported = false;
  /** Whether THIS task has already attempted its one checkpoint — reset at the start of every run() call. Attempted, not "succeeded": a non-git workspace or any other createCheckpoint failure still marks this true so every subsequent write this task doesn't retry it. */
  private checkpointAttemptedThisTask = false;
  /** Security audit findings H3 and final-review Critical #2: a
   * PROJECT_SCRIPT command (`npm test`/`pytest`/`cargo test`/`go test` —
   * running a repo's own test-runner script, arbitrary repo-defined code)
   * always evaluates to ASK from permissions.ts's own stateless
   * perspective, in every mode. This is the once-per-task memo that lets
   * it stop asking after the first approval THIS task — shared by BOTH
   * the places a PROJECT_SCRIPT run_command can originate: the model
   * issuing one directly (the main per-call loop below) and auto-verify
   * injecting one after a successful edit (autoVerifyAfterEdit). Fixing
   * only the auto-verify call site (the original H3 fix) left a model
   * calling run_command("npm test") directly completely unguarded — the
   * same hole, reachable a different way. Reset at the start of every
   * run() call, matching checkpointAttemptedThisTask's own once-per-task
   * granularity.
   *
   * Code-review finding: this memo originally keyed off classifyCommand's
   * PROJECT_SCRIPT *category* (plus hasShellMetacharacters/
   * hasEscapingArguments) rather than the exact command text. Those two
   * checks catch shell-metacharacter injection but not flag injection —
   * "npm test --script-shell=./x.sh", "go test -exec=./x", and
   * "pytest -p evilplugin" all classify as PROJECT_SCRIPT with no shell
   * metacharacters and no escaping-argument shape, so approving a bare
   * "npm test" once silently authorized any of those later in the same
   * task, never shown to the user. isApprovedVerifyCommand() below now
   * requires an exact match against KNOWN_VERIFY_COMMANDS — the same
   * fixed, closed set (and the same trust boundary) permissions.ts's own
   * AUTO_SAFE mode already uses — which makes those checks redundant
   * (an exact string match can't contain injected flags or
   * metacharacters) and closes the gap outright rather than attempting to
   * heuristically detect every way a command string could be dangerous. */
  private projectScriptApprovedThisTask = false;

  /** Single source of truth for "is this exactly one of the project's own
   * known verify commands" — shared by both places a PROJECT_SCRIPT
   * run_command can originate (the main per-call loop and
   * autoVerifyAfterEdit), so the two can't independently drift into
   * different safety postures the way they did before this check existed
   * (see projectScriptApprovedThisTask's own doc comment above). */
  private isApprovedVerifyCommand(command: string): boolean {
    return (KNOWN_VERIFY_COMMANDS as readonly string[]).includes(command.trim());
  }
  /**
   * Whether the model's MOST RECENT attempt at a WRITE-permission tool this
   * task was denied or rejected — reset at the start of every run() call,
   * and every time any write attempt happens (set true only if that attempt
   * was denied/rejected; cleared back to false the moment any write actually
   * succeeds). Feeds the corrective-nudge check below: if the model already
   * tried to write and was told no, that's a real policy decision to
   * respect, not the "described code instead of writing it" failure the
   * nudge exists to catch — but that grace must not persist forever. It
   * used to be a plain "has any write ever been attempted this task" flag,
   * which meant a task that wrote file 1 successfully then described files
   * 2 and 3 in prose (never calling edit_file for them) was never nudged
   * for those — the earlier success permanently disarmed the check for the
   * rest of the task. Scoping it to "was the most recent attempt a denial"
   * instead closes that gap while still preserving its original purpose.
   */
  private wroteThisTask = false;
  /** The files this task has changed or deleted, as the model named them. Used to find a numbered step that was skipped. */
  private changedPathsThisTask = new Set<string>();
  private unfinishedNudgesThisTask = 0;
  private unfinishedNudgeStalls = 0;
  private lastUnfinishedNudgeSize = -1;
  /** Whether ANY write this task has actually succeeded (unlike wroteThisTask, this never gets cleared once true) — reset at the start of every run() call. Lets the "final" branch tell a genuinely completed task apart from one where the corrective nudge fired and the model still never wrote anything, even after being told to. */
  private anyWriteSucceededThisTask = false;
  /**
   * Whether a write has succeeded since the last auto-verify attempt (or
   * since task start, if none has run yet) — reset at the start of every
   * run() call, set true on every successful WRITE-tool execution, cleared
   * the moment an auto-verify attempt actually runs (see autoVerifyAfterEdit
   * and its call site in the "final" branch below). This makes auto-verify
   * fire once per NEW batch of writes, not just once per task — a model
   * that edits again after a failed verification still gets checked again
   * before it's allowed to claim done a second time, bounded by the
   * existing per-task turn budget either way.
   */
  private writeSucceededSinceLastVerify = false;
  /** How many corrective nudges (see the "final" branch in run()) have fired this task — reset to 0 at the start of every run() call. Capped at MAX_CORRECTIVE_NUDGE_ATTEMPTS so a model that ignores every attempt doesn't loop forever; verified live that a single nudge isn't always enough for a smaller/more reluctant model, which can apologize in prose right back instead of complying the first time but still comply on a later attempt. */
  private correctiveNudgeAttemptsThisTask = 0;
  /** Set when a write was refused this task because no folder is open (see the refusal in executeToolCall). */
  private noFolderRefusedThisTask = false;
  /** One retry of an empty reply for each task. */
  private emptyReplyRetriedThisTask = false;
  /** Tool calls that the model itself made in this task and that ran. */
  private modelToolCallsThisTask = 0;
  /** How many times this task the model was told its answer names files that do not exist. */
  private ungroundedNudgesThisTask = 0;
  /** The arguments of every tool call run this task: a file path the model passed to a tool is not an invented one. */
  private toolArgsTextThisTask = "";
  /** What the model has really seen of the project this task besides whole-file reads: the files it edited and the lines grep returned. */
  private groundedTextThisTask = "";
  private unreadFileNudgesThisTask = 0;
  private smallModelWarningShown = false;
  /** Pushes in this task after the model announced a step and stopped. */
  private announcedActionNudgesThisTask = 0;
  /** How many times this task the model was sent back for saying it cannot reach files before it tried a tool. */
  private noAccessNudgesThisTask = 0;
  /** True when the most recent run_command of this task failed. */
  private lastCommandFailedThisTask = false;
  /** Whether THIS task's first-turn plan has already been proposed — reset at the start of every run() call. Gates only turn 1; once a task's plan has been shown (and approved), later turns in that same task run normally. */
  private planProposedThisTask = false;

  /**
   * The session's real primary — provider/model/label/fallbackProviders as
   * originally configured, captured once here and never touched again. A
   * mid-task fallback switch mutates this.opts directly (see run()'s catch
   * block) so the rest of THAT task keeps using the fallback, but the spec
   * only promises the switch "for the remainder of the task" — restored
   * from these at the top of every run() so a later task in the same
   * session starts back on the real primary, with the full fallback list
   * available again, rather than staying pinned to whatever provider the
   * previous task happened to end on.
   */
  private readonly originalProvider: ModelProvider;
  private readonly originalModel: string;
  private readonly originalProviderLabel: string | undefined;
  private readonly originalFallbackProviders: { provider: ModelProvider; model: string; label: string }[] | undefined;

  constructor(private opts: AgentSessionOptions) {
    this.permissions = new PermissionEngine(opts.permissionMode);
    this.originalProvider = opts.provider;
    this.originalModel = opts.model;
    this.originalProviderLabel = opts.providerLabel;
    this.originalFallbackProviders = opts.fallbackProviders;
    if (opts.initialMessages && opts.initialMessages.length > 0) {
      this.messages = [...opts.initialMessages];
      // Deferred-minor finding M5: without this, a session resumed after
      // an app restart has an empty loadedSkillIds regardless of what
      // its own prior history shows — the first matching task after
      // resume would re-inject a skill already loaded before the
      // restart. Scanning the seeded history for the same synthetic
      // load_skill tool-call shape autoLoadSkills itself produces keeps
      // this in sync with that shape without a separate stored list.
      const first = this.messages[0];
      if (first?.role === "system" && typeof first.content === "string" && first.content.includes(PROJECT_INSTRUCTIONS_HEADER)) {
        this.loadedSkillIds.add(PROJECT_INSTRUCTIONS_ID);
      }
      for (const m of this.messages) {
        if (m.role !== "assistant" || !m.tool_calls) continue;
        for (const call of m.tool_calls) {
          if (call.name === "load_skill" && typeof call.arguments.id === "string") {
            this.loadedSkillIds.add(call.arguments.id);
          }
        }
      }
    } else {
      const basePrompt = opts.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
      const prompt =
        opts.hasWorkspace === false
          ? `${basePrompt}\n\nNo workspace folder is open right now, so this is chat-only: do not call edit_file, delete_file, or run_command — answer in conversation instead. If the user wants file edits or commands run, tell them to choose a workspace first (top of the composer).`
          : basePrompt;
      this.messages.push({ role: "system", content: prompt });
    }
    if (opts.initialCheckpointHash) this.checkpointHash = opts.initialCheckpointHash;
    this.setAllowedCommands(opts.allowedCommands ?? []);
    // A resumed session keeps its old system prompt, so the notes are refreshed here too: a note saved in another session shows up.
    if (opts.memoryNotes !== undefined) this.setMemoryNotes(opts.memoryNotes);
  }

  /** Puts the saved notes in the system prompt, or removes them with null. Also called when the session moves to another workspace, whose project notes differ. */
  setMemoryNotes(notes: string | null): void {
    this.opts.memoryNotes = notes;
    const system = this.messages[0];
    if (!system || system.role !== "system" || typeof system.content !== "string") return;
    system.content = withMemoryNotes(system.content, notes, PROJECT_INSTRUCTIONS_HEADER);
  }

  /** History length at the last failed compaction: no retry until the history has grown past it by a few messages. */
  private compactionFailedAtLength = -1;

  /**
   * Replaces older turns with a model-written summary when the history
   * nears the context window. Never fails the task: if the summary call
   * fails or returns nothing, the history stays as it was.
   */
  private async *compactIfNeeded(force = false): AsyncGenerator<AgentEvent, boolean> {
    const window = this.opts.contextWindowTokens ?? this.opts.provider.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
    if (!force) {
      if (estimateTokens(this.messages, this.opts.tools.toSchema()) <= window * COMPACTION_THRESHOLD) return false;
      if (this.compactionFailedAtLength >= 0 && this.messages.length < this.compactionFailedAtLength + 4) return false;
    }
    // First the step that needs no model call: drop the large tool
    // results of earlier requests. Often that is enough.
    const pruned = pruneOldToolResults(this.messages);
    if (pruned.removed > 0) {
      this.messages = pruned.messages;
      this.forgetUnseenReads();
      yield { type: "status", message: `Removed ${pruned.removed} old tool result${pruned.removed === 1 ? "" : "s"} to free up context.` };
      if (!force && estimateTokens(this.messages, this.opts.tools.toSchema()) <= window * COMPACTION_THRESHOLD) return true;
    }
    const plan = planCompaction(this.messages, window);
    if (!plan) return pruned.removed > 0;

    yield { type: "status", message: "Compacting earlier conversation to free up context..." };
    let summary = "";
    try {
      // Sized so the summary request itself fits in a small local model's window.
      const transcript = renderTranscript(plan.toSummarize, Math.floor(window * 1.4));
      const response = await this.opts.provider.chat({
        model: this.opts.model,
        messages: [
          { role: "system", content: SUMMARY_SYSTEM_PROMPT },
          { role: "user", content: transcript },
        ],
        maxTokens: 700,
        signal: this.abortController?.signal,
      });
      if (response.usage) {
        yield { type: "usage", model: this.opts.model, inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens };
      }
      if (response.turn.type === "final") summary = response.turn.content.trim();
    } catch {
      // Handled below, the same as an empty summary.
    }
    if (this.cancelled || this.stopRequested) return false;
    if (!summary) {
      this.compactionFailedAtLength = this.messages.length;
      yield { type: "status", message: "Could not compact the conversation. Continuing with the full history." };
      return pruned.removed > 0;
    }

    this.messages = buildCompactedHistory(plan, summary);
    this.compactionFailedAtLength = -1;
    this.forgetUnseenReads();
    yield { type: "status", message: "Compacted earlier conversation to free up context." };
    return true;
  }

  /** A file whose content is no longer in the history does not count as read, so the read-before-write check applies to it again. */
  private forgetUnseenReads(): void {
    const stillVisible = readPathsIn(this.messages);
    for (const p of [...this.readPaths]) if (!stillVisible.has(p)) this.readPaths.delete(p);
  }

  /**
   * Compacts now, whatever the history's size: the /compact command.
   * Runs like a task, between tasks, and always ends with a done event.
   */
  async *compactNow(): AsyncGenerator<AgentEvent> {
    this.stopRequested = false;
    this.abortController = new AbortController();
    const before = this.messages.length;
    const compacted = yield* this.compactIfNeeded(true);
    if (compacted) {
      const summary = this.messages.length < before ? `Compacted ${before} messages into ${this.messages.length}.` : "Removed old tool results to free up context.";
      yield { type: "done", success: true, summary };
    } else if (this.cancelled || this.stopRequested) {
      yield { type: "done", success: false, summary: "Stopped." };
    } else if (this.compactionFailedAtLength === this.messages.length) {
      yield { type: "done", success: false, summary: "Could not compact the conversation." };
    } else {
      yield { type: "text", text: "There is not enough earlier conversation to compact yet." };
      yield { type: "done", success: true, summary: "Nothing to compact." };
    }
  }

  /** A copy of the current conversation history, safe to persist or inspect without risking mutation of the live session. */
  getMessages(): ChatMessage[] {
    return [...this.messages];
  }

  /**
   * Updates the workspace tools resolve paths against, in place — no
   * provider/model involved, so this is safe to call on a live session
   * between tasks (never call it mid-run() — the effect on a tool call
   * already in flight is undefined).
   */
  setWorkspaceRoot(workspaceRoot: string, hasWorkspace = true): void {
    // Final-review finding I1: renderer.ts's applySessionEdits ("Edit
    // settings…") always passes the CURRENT workspaceRoot through to this
    // call, even when the user only changed mode/planFirst and never
    // touched the workspace field — so this must only clear the
    // checkpoint for an ACTUAL path change, or a plain mode-only edit
    // silently wipes Revert/"View changes" with no workspace switch
    // having happened at all.
    const changed = workspaceRoot !== this.opts.workspaceRoot;
    this.opts.workspaceRoot = workspaceRoot;
    if (!changed) return;
    // Security-review finding: hasWorkspace must only ever be promoted on
    // an ACTUAL path change, gated behind the same `changed` check as the
    // checkpoint/skill resets below — never unconditionally. Per the I1
    // comment above, updateLiveSessionSettings calls this on every
    // settings apply, re-sending the session's CURRENT workspaceRoot even
    // when the user only changed mode/planFirst and never touched the
    // workspace field. Setting hasWorkspace = true unconditionally would
    // let that redundant, unrelated re-send silently promote a session
    // that never had a real workspace (the os.homedir() fallback) into
    // one that does — defeating the whole no-workspace guard with no
    // folder ever actually having been chosen. Gating on `changed` means
    // the only way hasWorkspace flips to true is the one real way a user
    // leaves chat-only mode: actually picking a different folder.
    this.opts.hasWorkspace = hasWorkspace;
    // Correctness audit finding (session Medium #3): a checkpoint hash is
    // a commit inside a SPECIFIC git repo — carrying it over into a
    // different workspace would make a later revert try to check out
    // that hash inside the WRONG repo, which almost always throws
    // (unknown revision / not a git repo at all). The old checkpoint is
    // simply inapplicable here, not something to silently keep offering.
    this.checkpointHash = null;
    // Always-allowed commands belong to one workspace. The caller sets
    // the new workspace's own rules with setAllowedCommands.
    this.allowedCommands.clear();
    // The unprompted-change state is about the old workspace's files.
    this.appliedWriteWithoutPrompt = false;
    // Deferred-minor finding M5: loadedSkillIds tracks what's been
    // injected for THIS workspace's own skills — carrying it across a
    // workspace switch would wrongly suppress a different project's
    // user-authored skill that happens to share an id with one already
    // loaded from the PREVIOUS workspace, even though it's genuinely
    // different content the user has never seen or approved here.
    this.loadedSkillIds.clear();
    // The instruction file belongs to the old workspace too.
    this.setProjectInstructions(null);
  }

  /** Puts the workspace's instruction file in the system prompt, or removes it with null. */
  private setProjectInstructions(section: string | null): void {
    const system = this.messages[0];
    if (!system || system.role !== "system" || typeof system.content !== "string") return;
    const at = system.content.indexOf(PROJECT_INSTRUCTIONS_HEADER);
    const base = at === -1 ? system.content : system.content.slice(0, at).trimEnd();
    system.content = section === null ? base : `${base}\n\n${section}`;
  }

  /** How many characters of one tool result this session's model is shown. */
  private resultBudgetChars(): number {
    return toolResultBudgetChars(this.opts.contextWindowTokens ?? this.opts.provider.contextWindowTokens);
  }

  private delegationsThisTask = 0;
  /**
   * Events from helpers that the main loop passes on while a delegate tool runs: token use, and, for a
   * helper that may change files, its tool calls and approval requests, so the person can see them and
   * answer them in the same window.
   */
  private pendingSubagentEvents: AgentEvent[] = [];
  private helperEventWake: (() => void) | null = null;
  /** The helpers that may change files and are running now (see setPermissionMode). */
  private activeWorkers = new Set<AgentSession>();
  private helperCounter = 0;

  private pushHelperEvent(event: AgentEvent): void {
    this.pendingSubagentEvents.push(event);
    const wake = this.helperEventWake;
    this.helperEventWake = null;
    wake?.();
  }

  /** Yields the helpers' events as they arrive, until the delegate tool call has finished. */
  private async *pumpHelperEvents(running: Promise<unknown>): AsyncGenerator<AgentEvent> {
    let settled = false;
    const done = running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    while (!settled) {
      if (this.pendingSubagentEvents.length === 0) await Promise.race([done, new Promise<void>((resolve) => (this.helperEventWake = resolve))]);
      yield* this.pendingSubagentEvents.splice(0);
    }
    yield* this.pendingSubagentEvents.splice(0);
  }

  /**
   * Runs one delegated task in a separate session with a fresh context, and returns its final answer.
   * The helper shares this session's model and hooks. A research helper runs in read-only mode with
   * only the read and search tools. A helper with `write` set may also edit files and run commands,
   * but only under this session's own permission mode: its approvals go to the same window, and it
   * cannot start a helper of its own.
   */
  private async runSubagent(task: string, roleName?: string, options: { write?: boolean } = {}): Promise<{ ok: true; text: string; toolCalls: number; changedFiles?: string[] } | { ok: false; error: string }> {
    const write = options.write === true;
    if (write && this.permissions.getMode() === "PLAN") {
      return { ok: false, error: "Plan mode is on: no helper may change files. Describe the plan instead, or ask the user to leave plan mode." };
    }
    // A role is looked up before a helper is counted, so a wrong name costs nothing.
    let systemPrompt = write ? SUBAGENT_WORKER_PROMPT : SUBAGENT_SYSTEM_PROMPT;
    if (roleName) {
      const roles = await loadAgentRoles(this.opts.agentsDir);
      const role = roles.find((r) => r.name === roleName.trim().toLowerCase());
      if (!role) return { ok: false, error: `There is no role "${roleName}". The roles are: ${roleListText(roles)}. Leave the role out for a plain helper.` };
      systemPrompt = roleSystemPrompt(systemPrompt, role, write);
    }
    if (this.delegationsThisTask >= MAX_DELEGATIONS_PER_TASK) {
      return { ok: false, error: `The limit of ${MAX_DELEGATIONS_PER_TASK} helpers for one task is reached. Continue with what you have.` };
    }
    this.delegationsThisTask++;
    // The window finds a pending approval by the call's id, so a helper's ids get a prefix that no other call has.
    const prefix = `helper${++this.helperCounter}:`;
    const named = (call: ToolCall): ToolCall => ({ ...call, id: `${prefix}${call.id}` });
    const helper = new AgentSession({
      workspaceRoot: this.opts.workspaceRoot,
      hasWorkspace: this.opts.hasWorkspace,
      model: this.opts.model,
      provider: this.opts.provider,
      tools: write ? workerToolRegistry() : readOnlyToolRegistry(),
      permissionMode: write ? this.permissions.getMode() : "PLAN",
      systemPrompt,
      maxTurns: write ? WORKER_MAX_TURNS : SUBAGENT_MAX_TURNS,
      getHooks: this.opts.getHooks,
      isHelper: true,
      contextWindowTokens: this.opts.contextWindowTokens,
      ...(write
        ? {
            onApprovalNeeded: (call: ToolCall) => (this.opts.onApprovalNeeded ? this.opts.onApprovalNeeded(named(call)) : Promise.resolve({ approved: false })),
            onUnpromptedWrite: this.opts.onUnpromptedWrite,
          }
        : {}),
    });
    const signal = this.abortController?.signal;
    const stopHelper = () => helper.cancel();
    if (signal?.aborted) return { ok: false, error: "The task was stopped." };
    signal?.addEventListener("abort", stopHelper);
    if (write) this.activeWorkers.add(helper);
    let text = "";
    let toolCalls = 0;
    let success = false;
    let error = "";
    const changed = new Set<string>();
    try {
      for await (const event of helper.run(task)) {
        if (event.type === "usage") this.pushHelperEvent(event);
        else if (event.type === "tool.start") {
          toolCalls++;
          if (write) this.pushHelperEvent({ type: "tool.start", call: named(event.call), helper: true });
        } else if (event.type === "permission.request" && write) {
          if (event.decision === "ALLOW" && (event.call.name === "edit_file" || event.call.name === "delete_file")) this.appliedWriteWithoutPrompt = true;
          this.pushHelperEvent({ ...event, call: named(event.call), helper: true });
        } else if (event.type === "tool.result" && write) {
          const path = event.call.arguments.path;
          if (event.result.ok && (event.call.name === "edit_file" || event.call.name === "delete_file") && typeof path === "string") {
            changed.add(path);
            this.anyWriteSucceededThisTask = true;
            this.writeSucceededSinceLastVerify = true;
            this.groundedTextThisTask += `${JSON.stringify(path)}\n`;
          }
          this.pushHelperEvent({ type: "tool.result", call: named(event.call), result: event.result, helper: true });
        } else if (event.type === "text") text = event.text;
        else if (event.type === "error") error = event.message;
        else if (event.type === "done") success = event.success;
      }
    } catch (err: any) {
      error = err?.message ?? String(err);
    } finally {
      signal?.removeEventListener("abort", stopHelper);
      this.activeWorkers.delete(helper);
    }
    if (signal?.aborted) return { ok: false, error: "The task was stopped." };
    if (!success || !text.trim()) return { ok: false, error: `The helper did not finish: ${error || "it returned no answer"}.` };
    return { ok: true, text: text.trim(), toolCalls, ...(write ? { changedFiles: [...changed].sort() } : {}) };
  }

  /** The user's hooks for the task that is running. Reloaded at the start of each task. */
  private hooks: Hook[] = [];
  /** Commands this session started with run_command's background option. They outlive a task and end when the session is cancelled or the app quits. */
  private readonly background = new BackgroundCommands();

  private allowedCommands = new Set<string>();

  /** Replaces the always-allowed commands, for example after a workspace change or when a rule is removed in settings. */
  setAllowedCommands(commands: string[]): void {
    this.allowedCommands = this.canUseCommandRules() ? new Set(commands.map((c) => c.trim()).filter(isRememberableCommand)) : new Set();
  }

  /** True when the person chose a workspace folder. A session with none runs in the home folder, which is not a workspace they chose. */
  hasChosenWorkspace(): boolean {
    return this.opts.hasWorkspace !== false && this.opts.workspaceRoot !== os.homedir();
  }

  /** Rules belong to a workspace the user chose. The home-directory fallback is not one. */
  private canUseCommandRules(): boolean {
    return this.hasChosenWorkspace();
  }

  /**
   * True once this session has applied a file change with no prompt (an
   * auto-edit mode). A remembered command runs whatever the workspace's
   * files say, for example a package.json script, so after a change the
   * user never saw it must ask again. Otherwise the agent could rewrite
   * the script and then run it unprompted. Reset only when the session
   * moves to a different workspace.
   */
  private appliedWriteWithoutPrompt = false;

  getAllowedCommands(): string[] {
    return [...this.allowedCommands];
  }

  /** The workspace a checkpoint hash (see getCheckpointHash) needs to be reverted against — reads the same live opts.workspaceRoot setWorkspaceRoot mutates, so this is never stale even after a mid-session workspace edit. */
  getWorkspaceRoot(): string {
    return this.opts.workspaceRoot;
  }

  /** Updates the permission policy in place — same in-place, between-tasks-only contract as setWorkspaceRoot. */
  setPermissionMode(mode: PermissionMode): void {
    this.permissions = new PermissionEngine(mode);
    // A helper that may change files works under this session's mode, so a change reaches it at once.
    for (const worker of this.activeWorkers) worker.setPermissionMode(mode);
  }

  /** Updates whether the next task's first turn gets held for approval before executing — same in-place, between-tasks-only contract as setWorkspaceRoot/setPermissionMode. */
  setPlanFirst(planFirst: boolean): void {
    this.opts.planFirst = planFirst;
  }

  /** Reads the live permission mode — same never-stale contract as getWorkspaceRoot, so a caller persisting session state (sessionRegistry.ts) always sees the result of the most recent setPermissionMode, not whatever mode the session started with. */
  getPermissionMode(): PermissionMode {
    return this.permissions.getMode();
  }

  /** Reads the live planFirst setting — same never-stale contract as getPermissionMode. */
  getPlanFirst(): boolean {
    return this.opts.planFirst ?? false;
  }

  cancel() {
    this.cancelled = true;
    this.abortController?.abort();
    this.background.stopAll();
  }

  /** Stops only the CURRENTLY RUNNING task — see the stopRequested field's own doc comment for how this differs from cancel(). No-op if nothing is running (abortController is null between tasks); the caller (sessionRegistry.ts's stopTask) checks entry.inFlightOperation's kind itself before ever reaching this, but a redundant call here is harmless either way. */
  stopCurrentTask() {
    this.stopRequested = true;
    this.abortController?.abort();
  }

  /**
   * Computes a diff for an edit_file call to attach to its permission.request
   * event, so the UI can show a real diff instead of just a filename before
   * the user decides — computed here (before the tool ever runs), not inside
   * editFileTool itself, since the whole point is showing it BEFORE the write
   * happens. Reads the file fresh from disk rather than relying on an earlier
   * read_file result in the conversation, so the diff reflects the file's
   * actual current state even if it changed since the model last read it.
   * Returns undefined for anything that isn't a well-formed edit_file call
   * (including whenever the tool's own execute() would itself refuse it —
   * e.g. a path escaping the workspace root) — the permission-request event
   * just omits `diff` in that case, same as for every non-edit_file call.
   */
  private async computeEditDiffForCall(call: ToolCall) {
    if (call.name !== "edit_file") return undefined;
    const relPath = call.arguments.path;
    const newContent = call.arguments.content;
    if (typeof relPath !== "string" || typeof newContent !== "string") return undefined;
    // Security audit finding (confirmed, medium): naive-workspace-check.
    // This used to be its own inline path.resolve+startsWith check, which
    // workspacePath.ts's own header comment documents as broken (findings
    // H2/M2: no trailing-separator guard, no symlink resolution) — exactly
    // the pattern editFileTool itself was hardened away from. Reusing
    // resolveWithinWorkspace here means a symlink escaping the workspace
    // is refused before this pre-approval diff ever reads anything,
    // matching editFileTool's own containment check exactly.
    const resolved = await resolveWithinWorkspace(this.opts.workspaceRoot, relPath);
    if (!resolved.ok) return undefined;
    const abs = resolved.abs;
    let oldContent: string | null;
    try {
      oldContent = await fs.readFile(abs, "utf8");
    } catch {
      oldContent = null; // doesn't exist yet — the whole new content shows as added
    }
    return computeFileDiff(oldContent, newContent);
  }

  /**
   * An edit_file call is accepted in two shapes: a full `content` (today's
   * existing behavior, unchanged by this method) or `old_string`/`new_string`
   * (a targeted replace, for changing a small part of a large file without
   * regenerating the whole thing). This resolves the second shape into the
   * first — reading the file's current content and computing the full
   * replacement — so every call downstream (permission evaluation, diff
   * computation, the tool's own execute()) only ever has to understand plain
   * `content`. Any call that isn't edit_file, or that already carries a
   * string `content`, passes through completely unchanged.
   */
  private async resolveEditFileCall(call: ToolCall): Promise<{ ok: true; call: ToolCall } | { ok: false; error: string }> {
    if (call.name !== "edit_file") return { ok: true, call };
    const args = call.arguments as Record<string, unknown>;
    if (typeof args.content === "string") {
      // Repaired here, before the approval preview and the write, so the person sees the file that is written.
      const repaired = repairDoubleEscapedNewlines(args.content);
      const refusal = await this.refuseWipe(args.path, repaired);
      if (refusal) return { ok: false, error: refusal };
      return { ok: true, call: repaired === args.content ? call : { ...call, arguments: { ...call.arguments, content: repaired } } };
    }
    if (args.old_string === undefined && args.new_string === undefined) {
      return { ok: true, call }; // neither shape supplied — let editFileTool's own validation report the missing content.
    }
    const relPath = args.path;
    const oldString = args.old_string;
    const newString = args.new_string;
    if (typeof relPath !== "string" || typeof oldString !== "string" || typeof newString !== "string") {
      return { ok: false, error: "edit_file's old_string/new_string mode requires path, old_string, and new_string to all be strings." };
    }
    if (isProtectedPath(relPath)) {
      return { ok: false, error: `Refusing to read protected path: ${relPath}` };
    }
    const resolved = await resolveWithinWorkspace(this.opts.workspaceRoot, relPath);
    if (!resolved.ok) {
      return { ok: false, error: resolved.error };
    }
    let existingContent: string;
    try {
      existingContent = await fs.readFile(resolved.abs, "utf8");
    } catch (err: any) {
      return { ok: false, error: `old_string/new_string edit requires an existing file — could not read ${relPath}: ${err.message}` };
    }
    const result = applyOldStringReplace(existingContent, oldString, newString, args.replace_all === true);
    if (!result.ok) {
      return { ok: false, error: `${relPath}: ${result.error}` };
    }
    return { ok: true, call: { ...call, arguments: { ...call.arguments, content: result.newContent } } };
  }

  /**
   * The nudge for a task whose numbered steps or listed files were not all changed, or null. It stops after a nudge that was followed by no new change. Numbered steps are checked once some change was made (before
   * that, the other checks decide). A list of files is checked always: a model that was refused and
   * gave up has changed nothing.
   */
  private takeUnfinishedWorkNudge(task: string): { nudge: string; status: string } | null {
    if (this.opts.hasWorkspace === false || this.unfinishedNudgesThisTask >= MAX_UNFINISHED_NUDGES) return null;
    const steps = this.anyWriteSucceededThisTask ? unfinishedSteps(task, this.changedPathsThisTask) : [];
    const files = steps.length > 0 ? [] : unfinishedFiles(task, this.changedPathsThisTask);
    if (steps.length === 0 && files.length === 0) return null;
    // A nudge that was followed by another changed file is progress, and does not use up the budget.
    const size = this.changedPathsThisTask.size;
    this.unfinishedNudgeStalls = size > this.lastUnfinishedNudgeSize ? 0 : this.unfinishedNudgeStalls + 1;
    if (this.unfinishedNudgeStalls > MAX_UNFINISHED_STALLS) return null;
    this.lastUnfinishedNudgeSize = size;
    this.unfinishedNudgesThisTask++;
    return steps.length > 0
      ? { nudge: unfinishedStepsNudge(steps), status: `The task has steps that are not done yet (${steps.map((x) => x.number).join(", ")}). Asking the model to finish them.` }
      : { nudge: unfinishedFilesNudge(files), status: `The task has files that were not changed (${files.join(", ")}). Asking the model to finish.` };
  }

  /**
   * A write of the whole file that leaves almost nothing of a big file is a mistake, not an edit: a
   * 3B model rewrote a 70-function file with a few lines when asked to add one line to it. In the
   * auto-approve modes nobody sees it first. Returns the error to give the model, or null.
   */
  private async refuseWipe(relPath: unknown, content: string): Promise<string | null> {
    if (typeof relPath !== "string") return null;
    const resolved = await resolveWithinWorkspace(this.opts.workspaceRoot, relPath);
    if (!resolved.ok) return null;
    let existing: string;
    try {
      existing = await fs.readFile(resolved.abs, "utf8");
    } catch {
      return null; // a new file
    }
    if (existing.length < WIPE_MIN_CHARS || content.length >= existing.length * WIPE_RATIO) return null;
    return `This would replace ${relPath} (${existing.length} characters) with much less text (${content.length} characters), which removes most of the file. To change part of a file, call edit_file with old_string and new_string. If you really mean to replace the whole file, call delete_file on it first.`;
  }

  getState(): AgentState {
    return this.state;
  }

  /**
   * Runtime-enforced grounding: a task naming a real file gets that file read
   * before the model's first turn, regardless of whether the model would have
   * chosen to call read_file itself. Prompt wording alone proved unreliable at
   * getting small/mid local models to read a named file before answering —
   * this makes it happen rather than asking nicely. A candidate that isn't a
   * real file at that path just fails read_file silently and is skipped.
   */
  private async *autoReadNamedFiles(task: string): AsyncGenerator<AgentEvent> {
    const tool = this.opts.tools.get("read_file");
    if (!tool || this.opts.hasWorkspace === false) return; // with no folder open the workspace is the home folder: nothing is read for the person

    // The files to read: each file the task names and, after a test
    // file, the local files that the test imports (see testImports.ts).
    const queue: { relPath: string; underTest: boolean }[] = extractFilenameCandidates(task).map((relPath) => ({ relPath, underTest: false }));
    for (let q = 0; q < queue.length; q++) {
      const { relPath, underTest } = queue[q]!;
      if (this.readPaths.has(relPath)) continue;

      const call: ToolCall = { id: `auto_${relPath}`, name: "read_file", arguments: { path: relPath } };
      // The agent's own automatic read goes through the user's hooks like any other read.
      const hookVerdict = await runBeforeHooks(this.hooks, call, this.opts.workspaceRoot, { signal: this.abortController?.signal });
      if (hookVerdict.blocked) {
        yield { type: "status", message: `Your hook blocked read_file: ${hookVerdict.message}` };
        continue;
      }
      const result = await tool.execute(call.arguments, {
        workspaceRoot: this.opts.workspaceRoot,
        // A file under test shares the room with the test file that was read before it.
        maxResultChars: underTest ? Math.floor(this.resultBudgetChars() / 2) : this.resultBudgetChars(),
        log: () => {},
      });
      if (!result.ok) continue;

      if (!underTest && isTestFile(relPath) && typeof result.output?.content === "string") {
        let added = 0;
        for (const tries of importCandidates(relPath, result.output.content)) {
          if (added >= MAX_FILES_UNDER_TEST) break;
          for (const candidate of tries) {
            const resolved = await resolveWithinWorkspace(this.opts.workspaceRoot, candidate);
            if (!resolved.ok) continue;
            const isFile = await fs.stat(resolved.abs).then((stat) => stat.isFile(), () => false);
            if (!isFile) continue;
            if (!this.readPaths.has(candidate) && !queue.some((item) => item.relPath === candidate)) {
              queue.push({ relPath: candidate, underTest: true });
              added++;
            }
            break;
          }
        }
      }

      this.readPaths.add(relPath);
      yield { type: "permission.request", call, decision: "ALLOW" };
      yield { type: "tool.start", call };
      yield { type: "tool.result", call, result };

      this.messages.push({ role: "assistant", content: "", tool_calls: [call] });
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: "read_file",
        content: toolResultText(result, this.resultBudgetChars()),
      });
      const partial = partialReadReminder(relPath, result, task);
      if (partial) this.messages.push({ role: "user", content: partial });
    }
  }

  /**
   * A question about what the open folder holds gets the folder listing before the model's first
   * turn, like autoReadNamedFiles does for a named file. Small models answered such a question by
   * asking the user for the path, or by saying they cannot see the files, without trying the tool.
   */
  private async *autoListFolder(task: string): AsyncGenerator<AgentEvent> {
    const describes = asksAboutProject(task, this.opts.workspaceRoot);
    if (this.opts.hasWorkspace === false || !(describes || asksWhatIsInFolder(task, this.opts.workspaceRoot))) return;
    const tool = this.opts.tools.get("list_directory");
    if (!tool) return;
    const call: ToolCall = { id: "auto_list_directory", name: "list_directory", arguments: { path: "." } };
    const hookVerdict = await runBeforeHooks(this.hooks, call, this.opts.workspaceRoot, { signal: this.abortController?.signal });
    if (hookVerdict.blocked) {
      yield { type: "status", message: `Your hook blocked list_directory: ${hookVerdict.message}` };
      return;
    }
    const result = await tool.execute(call.arguments, { workspaceRoot: this.opts.workspaceRoot, maxResultChars: this.resultBudgetChars(), log: () => {} });
    if (!result.ok) return;
    yield { type: "permission.request", call, decision: "ALLOW" };
    yield { type: "tool.start", call };
    yield { type: "tool.result", call, result };
    // The names in the listing are seen, so an answer that names them is not "from memory".
    this.groundedTextThisTask += `${JSON.stringify(result.output)}\n`;
    this.messages.push({ role: "assistant", content: "", tool_calls: [call] });
    this.messages.push({ role: "tool", tool_call_id: call.id, name: "list_directory", content: toolResultText(result, this.resultBudgetChars()) });
    if (describes) yield* this.autoReadOverviewFiles(Array.isArray(result.output?.entries) ? result.output.entries : []);
  }

  /** The README and a manifest or main file, so a "what is this project" answer comes from content and not from a bare list of names. */
  private async *autoReadOverviewFiles(entries: string[]): AsyncGenerator<AgentEvent> {
    const tool = this.opts.tools.get("read_file");
    if (!tool) return;
    for (const relPath of overviewFilesIn(entries)) {
      if (this.readPaths.has(relPath)) continue;
      const call: ToolCall = { id: `auto_${relPath}`, name: "read_file", arguments: { path: relPath } };
      const hookVerdict = await runBeforeHooks(this.hooks, call, this.opts.workspaceRoot, { signal: this.abortController?.signal });
      if (hookVerdict.blocked) {
        yield { type: "status", message: `Your hook blocked read_file: ${hookVerdict.message}` };
        continue;
      }
      // A protected or unreadable file fails inside the tool, as for any other read.
      const result = await tool.execute(call.arguments, { workspaceRoot: this.opts.workspaceRoot, maxResultChars: Math.floor(this.resultBudgetChars() / 2), log: () => {} });
      if (!result.ok) continue;
      this.readPaths.add(relPath);
      yield { type: "permission.request", call, decision: "ALLOW" };
      yield { type: "tool.start", call };
      yield { type: "tool.result", call, result };
      this.groundedTextThisTask += `${JSON.stringify(result.output)}\n`;
      this.messages.push({ role: "assistant", content: "", tool_calls: [call] });
      this.messages.push({ role: "tool", tool_call_id: call.id, name: "read_file", content: toolResultText(result, this.resultBudgetChars()) });
    }
    // The shape of the code: which functions and classes each file holds. App-added context, not a tool the model can pick.
    // The map reads many files, and a hook runs once per call. A user's hook that guards reads cannot check each one, so with such a hook the app builds no map.
    const readsGuarded = this.hooks.some((h) => h.event === "before_tool" && (h.tool === "*" || h.tool === "read_file"));
    const map = readsGuarded ? "" : await buildRepoMap(this.opts.workspaceRoot, Math.floor(this.resultBudgetChars() / 2)).catch(() => "");
    if (map) {
      yield { type: "status", message: "Built a map of the project's code." };
      this.groundedTextThisTask += `${map}\n`;
      this.messages.push({ role: "user", content: `[Note from the app, not from the user] ${map}` });
    }
  }

  /** Final-review finding I1: the old `.slice(0, 6000)` truncated the
   * JSON.stringify'd RESULT, which could cut mid-string and hand the
   * model invalid JSON while the yielded event still showed the whole
   * body — UI and model disagreeing about what actually loaded. Capping
   * the body itself, before it goes into either the event or the
   * message, keeps both in sync and keeps the JSON always valid. */
  private static readonly MAX_SKILL_BODY_CHARS = 6000;

  /**
   * Mirrors autoReadNamedFiles' own shape and call site: runs once per
   * task, before the model's first turn, so a matching skill's guidance
   * is already in context rather than depending on the model to notice
   * and ask for it. Discovery happens fresh every call (user skills can
   * change between tasks; built-in skills are cached inside
   * discoverBuiltinSkills itself) — see skillLoader.ts.
   *
   * Security-review finding C1: a built-in skill ships with the app and
   * can't be planted by a repo, so it auto-loads with no approval. A
   * user-authored skill lives INSIDE the workspace — a cloned or
   * compromised repo could already contain a `.localagent/skills/`
   * file the human never wrote, crafted with a common trigger word so
   * it fires on an ordinary task and feeds the model attacker-chosen
   * "guidance" that looks exactly as authoritative as a real skill (it
   * can even silently override a built-in skill's id — see the override
   * check below). That's a materially different risk than the model
   * merely reading a file's content: a skill is specifically designed
   * to carry imperative authority over the model's behavior, injected
   * before the model's own first turn, with no selection step the user
   * controls. So a user-sourced skill ASKs — the same onApprovalNeeded
   * gate every other consequential action already goes through — with
   * the skill's full (untruncated) body, its triggers, and whether it
   * overrides a built-in skill, all in the call so the approval UI can
   * actually show what's about to be injected. A rejection is recorded
   * in loadedSkillIds too, so the user is never asked about the same
   * skill twice in one session.
   */
  private async *autoLoadSkills(task: string): AsyncGenerator<AgentEvent> {
    // The workspace's instruction file loads once per session, ahead of
    // any matched skill and outside MAX_SKILLS_PER_TASK. Skipped when no
    // real workspace was chosen: workspaceRoot is then only a default
    // directory, not a project the user picked.
    if (this.opts.hasWorkspace !== false && !this.loadedSkillIds.has(PROJECT_INSTRUCTIONS_ID)) {
      const instructions = await discoverProjectInstructions(this.opts.workspaceRoot);
      if (instructions) yield* this.loadProjectInstructions(instructions);
    }

    const [builtin, user] = await Promise.all([discoverBuiltinSkills(), discoverUserSkills(this.opts.workspaceRoot)]);
    const builtinIds = new Set(builtin.map((s) => s.id));

    // A user-authored skill overrides a built-in skill sharing its id —
    // lets a project customize a built-in skill's guidance without
    // forking the app. Insert built-in first, then user, so user's
    // Map.set() for the same id wins.
    const byId = new Map<string, SkillMetadata>();
    for (const skill of builtin) byId.set(skill.id, skill);
    for (const skill of user) byId.set(skill.id, skill);

    const matches = matchSkills(task, [...byId.values()], this.loadedSkillIds);
    const toLoad = matches.slice(0, MAX_SKILLS_PER_TASK);
    if (matches.length > MAX_SKILLS_PER_TASK) {
      const skipped = matches.slice(MAX_SKILLS_PER_TASK).map((s) => s.id).join(", ");
      console.warn(`[skills] ${matches.length - MAX_SKILLS_PER_TASK} matched skill(s) skipped this task (cap is ${MAX_SKILLS_PER_TASK}): ${skipped}`);
    }

    for (const skill of toLoad) {
      yield* this.injectSkill(skill, builtinIds.has(skill.id));
    }
  }

  /**
   * Asks the user to approve the workspace's instruction file, then puts
   * it in the system prompt. The interface gets the same load_skill
   * events as a skill, so the approval card and the loaded card look the
   * same. The conversation itself gets no load_skill messages.
   */
  private async *loadProjectInstructions(skill: SkillMetadata): AsyncGenerator<AgentEvent> {
    const call: ToolCall = {
      id: `skill_${skill.id}`,
      name: "load_skill",
      arguments: { id: skill.id, name: skill.name, description: skill.description, triggers: skill.triggers, body: skill.body, source: skill.source, overridesBuiltin: false },
    };
    yield { type: "permission.request", call, decision: "ASK" };
    const response = this.opts.onApprovalNeeded ? await this.opts.onApprovalNeeded(call) : { approved: false };
    // An answer either way is final for this session: a rejected file is not asked about again.
    this.loadedSkillIds.add(skill.id);
    if (!response.approved) return;

    const truncated = skill.body.length > AgentSession.MAX_SKILL_BODY_CHARS;
    const body = truncated ? skill.body.slice(0, AgentSession.MAX_SKILL_BODY_CHARS) : skill.body;
    this.setProjectInstructions(
      `${PROJECT_INSTRUCTIONS_HEADER}\n${projectInstructionsIntro(skill.name)}\n\n${body}`
    );
    yield { type: "tool.start", call };
    yield { type: "tool.result", call, result: { ok: true, output: { id: skill.id, name: skill.name, body, source: skill.source, truncated } } };
  }

  /** Shows one skill to the model as a synthetic load_skill call. A
   * user-sourced skill waits for approval first. */
  private async *injectSkill(skill: SkillMetadata, overridesBuiltin: boolean): AsyncGenerator<AgentEvent> {
    const isUserSourced = skill.source === "user";
    const call: ToolCall = {
      id: `skill_${skill.id}`,
      name: "load_skill",
      arguments: isUserSourced
        ? {
            id: skill.id,
            name: skill.name,
            description: skill.description,
            triggers: skill.triggers,
            body: skill.body,
            source: skill.source,
            overridesBuiltin,
          }
        : { id: skill.id },
    };

    const decision: PermissionDecision = isUserSourced ? "ASK" : "ALLOW";
    yield { type: "permission.request", call, decision };
    this.messages.push({ role: "assistant", content: "", tool_calls: [call] });

    if (decision === "ASK") {
      const response = this.opts.onApprovalNeeded ? await this.opts.onApprovalNeeded(call) : { approved: false };
      if (!response.approved) {
        // Recorded immediately — a rejected skill isn't asked about
        // again this session either, and there are no further yields
        // for this skill after this point for a cancellation to land
        // between.
        this.loadedSkillIds.add(skill.id);
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: "load_skill",
          content: JSON.stringify({ ok: false, error: "User rejected loading this project-authored skill." }),
        });
        return;
      }
    }

    const truncated = skill.body.length > AgentSession.MAX_SKILL_BODY_CHARS;
    const body = truncated ? skill.body.slice(0, AgentSession.MAX_SKILL_BODY_CHARS) : skill.body;
    if (truncated) {
      console.warn(
        `[skills] "${skill.id}"'s body was truncated to ${AgentSession.MAX_SKILL_BODY_CHARS} characters (was ${skill.body.length}) — the model only sees the truncated version.`
      );
    }
    const result = { ok: true, output: { id: skill.id, name: skill.name, body, source: skill.source, truncated } };

    yield { type: "tool.start", call };
    yield { type: "tool.result", call, result };

    this.messages.push({
      role: "tool",
      tool_call_id: call.id,
      name: "load_skill",
      content: JSON.stringify(result),
    });
    // Deferred-minor finding M6: marked loaded only here, AFTER the
    // skill has actually been shown (both yields fired, message
    // pushed) — not earlier, where a cancellation landing between
    // here and the final yield could mark a skill "loaded" that the
    // model never actually saw, permanently suppressing a real retry.
    this.loadedSkillIds.add(skill.id);
  }

  /**
   * Runtime-enforced verification, same principle as autoReadNamedFiles and
   * the corrective nudge above: don't just trust a "done" claim after a
   * write succeeded — actually run the project's own test command, if one
   * can be detected, and let the model see the real result before the task
   * actually finishes. Same spirit as demo.ts's scripted proof ("verified by
   * rerunning math.test.js... only reports success after seeing a real exit
   * code 0"), generalized to real sessions. Goes through the exact same
   * PermissionEngine check as any model-issued run_command call — this
   * never bypasses PLAN mode, ASK, or DENY.
   *
   * Returns true if a verify command was found and actually run (whether it
   * passed or not) — the caller loops back for one more turn either way, so
   * the model reacts to a real result instead of the task ending on an
   * unverified claim. Returns false if no recognizable verify command
   * exists for this workspace, or no run_command tool is registered — a
   * total no-op in both cases, identical to today's behavior.
   */
  private async *autoVerifyAfterEdit(): AsyncGenerator<AgentEvent, boolean> {
    // Mirrors the main dispatch loop's hasWorkspace guard: this only ever
    // runs after a successful WRITE, which the dispatch loop guard already
    // prevents with no real workspace — kept explicit rather than relying
    // on that invariant alone.
    if (this.opts.hasWorkspace === false) return false;
    const command = await detectVerifyCommand(this.opts.workspaceRoot);
    if (!command) return false;
    const tool = this.opts.tools.get("run_command");
    if (!tool) return false;

    const call: ToolCall = { id: `auto_verify_${this.turn}`, name: "run_command", arguments: { command } };
    let decision = this.permissions.evaluate(call, tool.permission, this.opts.workspaceRoot);
    // Security audit finding H3 / final-review Critical #2: detectVerifyCommand's
    // commands all classify as PROJECT_SCRIPT, which evaluate() always
    // answers ASK for from its own stateless perspective — running them
    // means executing this repo's own test-runner script, arbitrary
    // repo-defined code. This override (shared with the main per-call
    // loop above, for a model-issued run_command of the same kind) is
    // what lets it stop asking after the first approval THIS task.
    // isApprovedVerifyCommand() is always true here in practice (`command`
    // only ever comes from detectVerifyCommand's own KNOWN_VERIFY_COMMANDS
    // set), but checking it anyway keeps this call site symmetric with the
    // main loop's — one shared rule, not an implicit invariant that only
    // holds because of where this value happened to come from.
    if (decision === "ASK" && this.projectScriptApprovedThisTask && this.isApprovedVerifyCommand(command)) decision = "ALLOW";
    yield { type: "permission.request", call, decision };
    this.messages.push({ role: "assistant", content: "", tool_calls: [call] });

    if (decision === "DENY") {
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: "Permission denied by policy." }),
      });
      return true;
    }
    if (decision === "ASK") {
      const response = this.opts.onApprovalNeeded ? await this.opts.onApprovalNeeded(call) : { approved: false };
      if (!response.approved) {
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify({ ok: false, error: "User rejected this action." }),
        });
        return true;
      }
      this.projectScriptApprovedThisTask = true;
    }

    // The automatic test run goes through the user's hooks like a command the model asked for.
    const hookVerdict = await runBeforeHooks(this.hooks, call, this.opts.workspaceRoot, { signal: this.abortController?.signal });
    if (hookVerdict.blocked) {
      yield { type: "status", message: `Your hook blocked ${call.name}: ${hookVerdict.message}` };
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: toolResultText({ ok: false, error: `Blocked by the user's hook: ${hookVerdict.message}` }, this.resultBudgetChars()),
      });
      return true;
    }

    this.state = "EXECUTING_TOOL";
    yield { type: "tool.start", call };
    const result = await tool.execute(call.arguments, { workspaceRoot: this.opts.workspaceRoot, maxResultChars: this.resultBudgetChars(), log: () => {}, getGithubToken: this.opts.getGithubToken, memoryDir: this.opts.memoryDir, hasWorkspace: this.hasChosenWorkspace() });
    yield { type: "tool.result", call, result };
    if (call.name === "run_command") this.lastCommandFailedThisTask = !result.ok;
    const hookNotes = await runAfterHooks(this.hooks, call, result, this.opts.workspaceRoot, { signal: this.abortController?.signal });
    for (const note of hookNotes) yield { type: "status", message: `Your hook after ${call.name}: ${note}` };
    this.messages.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.name,
      content: toolResultText(hookNotes.length > 0 ? { ...result, hook_output: hookNotes } : result, this.resultBudgetChars()),
    });
    return true;
  }

  /** The current revert target, if any — the most recent task that actually wrote/executed something in a git workspace. Read by the caller (sessionRegistry) after each run(), not pushed as its own event stream, since it needs to survive independently of whatever events a specific run() happened to yield. */
  getCheckpointHash(): string | null {
    return this.checkpointHash;
  }

  /** Runs one task. The user's task_start hooks run first (a failing one stops the task) and the task_end hooks run when it is done. */
  async *run(
    task: string,
    attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }
  ): AsyncGenerator<AgentEvent> {
    for await (const event of this.runTaskBody(task, attachments)) {
      // Tell the window which background commands run, after a call that can change that and before the task ends.
      if (!this.opts.isHelper && ((event.type === "tool.result" && BACKGROUND_TOOLS.has(event.call.name)) || event.type === "done")) {
        const snapshot = this.backgroundSnapshot();
        if (snapshot) yield snapshot;
      }
      if (event.type === "done" && !this.opts.isHelper && this.hooks.some((h) => h.event === "task_end")) {
        const notes = await runTaskEndHooks(this.hooks, { success: event.success, summary: event.summary ?? "" }, this.opts.workspaceRoot, { signal: this.abortController?.signal });
        for (const note of notes) yield { type: "status", message: `Your hook at the end of the task: ${note}` };
      }
      yield event;
    }
  }

  /**
   * One plain question to the model: no tools, no history, no agent loop. For a job like "write a commit message",
   * where a small model in the full agent loop answers with an edit or a refusal. Returns null when the model fails.
   */
  async askOnce(system: string, user: string, maxTokens = 200): Promise<string | null> {
    try {
      const response = await this.opts.provider.chat({ model: this.opts.model, messages: [{ role: "system", content: system }, { role: "user", content: user }], tools: [], maxTokens, signal: this.abortController?.signal });
      return response.turn.type === "final" ? response.turn.content : null;
    } catch {
      return null;
    }
  }

  private appCommandCounter = 0;

  /**
   * Runs one command that the APP chose (not the model), through the same permission check, approval prompt, hooks and
   * history as a command the model asks for. Used by /commit for a model that cannot reliably run the commands itself.
   */
  async *runCommandForApp(command: string): AsyncGenerator<AgentEvent> {
    const call: ToolCall = { id: `app_cmd_${++this.appCommandCounter}`, name: "run_command", arguments: { command } };
    this.abortController ??= new AbortController();
    this.messages.push({ role: "assistant", content: "", tool_calls: [call] });
    yield* this.executeToolCall(call);
  }

  private lastBackgroundKey = "";

  /** The background-commands reading for the window, or null when nothing changed since the last one (and nothing ever ran). */
  private backgroundSnapshot(): AgentEvent | null {
    const running = this.background.list().filter((c) => c.status === "running").map((c) => ({ id: c.id, command: c.command.slice(0, 120) }));
    const key = running.map((c) => c.id).join(",");
    if (key === this.lastBackgroundKey) return null;
    this.lastBackgroundKey = key;
    return { type: "background", running };
  }

  private async *runTaskBody(
    task: string,
    attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }
  ): AsyncGenerator<AgentEvent> {
    this.messages.push({ role: "user", content: task, ...attachments });
    this.opts.provider = this.originalProvider;
    this.opts.model = this.originalModel;
    this.opts.providerLabel = this.originalProviderLabel;
    this.opts.fallbackProviders = this.originalFallbackProviders ? [...this.originalFallbackProviders] : this.originalFallbackProviders;
    this.state = "THINKING";
    this.checkpointAttemptedThisTask = false;
    this.projectScriptApprovedThisTask = false;
    this.wroteThisTask = false;
    this.changedPathsThisTask = new Set();
    this.unfinishedNudgesThisTask = 0;
    this.unfinishedNudgeStalls = 0;
    this.lastUnfinishedNudgeSize = -1;
    this.anyWriteSucceededThisTask = false;
    this.writeSucceededSinceLastVerify = false;
    this.correctiveNudgeAttemptsThisTask = 0;
    this.noFolderRefusedThisTask = false;
    this.emptyReplyRetriedThisTask = false;
    this.modelToolCallsThisTask = 0;
    this.ungroundedNudgesThisTask = 0;
    this.toolArgsTextThisTask = "";
    this.groundedTextThisTask = "";
    this.unreadFileNudgesThisTask = 0;
    this.lastCommandFailedThisTask = false;
    this.announcedActionNudgesThisTask = 0;
    this.noAccessNudgesThisTask = 0;
    this.planProposedThisTask = false;
    this.stopRequested = false;
    this.delegationsThisTask = 0;
    this.pendingSubagentEvents = [];
    this.abortController = new AbortController();
    // A hook can be a safety guard, so a hook file that cannot be loaded
    // stops the task before the model or any tool runs.
    try {
      this.hooks = this.opts.getHooks ? await this.opts.getHooks() : [];
    } catch (err: any) {
      this.hooks = [];
      this.state = "FAILED";
      yield { type: "error", message: `Your hooks could not be loaded, so the task did not run. ${err?.message ?? err}` };
      yield { type: "done", success: false, summary: "Hooks could not be loaded." };
      return;
    }
    if (!this.opts.isHelper && this.hooks.some((h) => h.event === "task_start")) {
      const started = await runTaskStartHooks(this.hooks, task, this.opts.workspaceRoot, { signal: this.abortController.signal });
      if (started.blocked) {
        this.messages.pop();
        this.state = "FAILED";
        yield { type: "error", message: `Your task_start hook stopped the task.${started.message ? ` ${started.message}` : ""}` };
        yield { type: "done", success: false, summary: "A task_start hook stopped the task." };
        return;
      }
      for (const note of started.notes) yield { type: "status", message: `Your hook at the start of the task: ${note}` };
    }
    // One time in a session: a very small embedded model is about to change files.
    if (!this.smallModelWarningShown && taskImpliesCreation(task)) {
      const warning = smallModelEditWarning(this.opts.model);
      if (warning) {
        this.smallModelWarningShown = true;
        yield { type: "status", message: warning };
      }
    }
    // Every task: a small embedded model is about to do a task that names many files.
    if (taskImpliesCreation(task)) {
      const note = bigTaskNote(this.opts.model, namedFiles(task).length);
      if (note) yield { type: "status", message: note };
    }
    yield* this.autoReadNamedFiles(task);
    yield* this.autoListFolder(task);
    yield* this.autoLoadSkills(task);
    const maxTurns = this.opts.maxTurns ?? 25;

    while (!this.cancelled && !this.stopRequested) {
      if (this.turn >= maxTurns) {
        this.state = "FAILED";
        yield { type: "error", message: `Stopped: exceeded max turns (${maxTurns}).` };
        yield { type: "done", success: false, summary: "Turn budget exceeded." };
        return;
      }

      yield* this.compactIfNeeded();
      if (this.cancelled || this.stopRequested) break;

      yield { type: "status", message: `Turn ${this.turn + 1}: thinking...` };

      let response;
      let streamedAnything = false;
      try {
        if (this.opts.provider.chatStream) {
          let gotDone: ChatResponse | undefined;
          for await (const streamEvent of this.opts.provider.chatStream({
            model: this.opts.model,
            messages: this.messages,
            tools: this.opts.tools.toSchema(),
            signal: this.abortController.signal,
          })) {
            if (streamEvent.type === "done") {
              gotDone = streamEvent.response;
              break;
            }
            if (streamEvent.type === "text") {
              streamedAnything = true;
              yield { type: "text.delta", text: streamEvent.text };
            } else if (streamEvent.type === "tool_call_start") {
              streamedAnything = true;
              yield { type: "tool_call.start", index: streamEvent.index, name: streamEvent.name };
            } else if (streamEvent.type === "tool_call_delta") {
              streamedAnything = true;
              yield { type: "tool_call.delta", index: streamEvent.index, argumentsDelta: streamEvent.argumentsDelta };
            } else if (streamEvent.type === "reset") {
              streamedAnything = true;
              yield { type: "stream.reset" };
            } else if (streamEvent.type === "perf") {
              // Deliberately does NOT set streamedAnything — this is an
              // ambient speed/context readout with no visible partial
              // text/tool-card state of its own, so a provider-fallback
              // retry's stream.reset (which only exists to clear THAT
              // kind of state) has nothing here to clear.
              yield { type: "perf", tokensPerSecond: streamEvent.tokensPerSecond, contextUsedTokens: streamEvent.contextUsedTokens, contextSizeTokens: streamEvent.contextSizeTokens };
            }
          }
          if (!gotDone) throw new Error("Provider's chatStream ended without a final 'done' event.");
          response = gotDone;
        } else {
          response = await this.opts.provider.chat({
            model: this.opts.model,
            messages: this.messages,
            tools: this.opts.tools.toSchema(),
            signal: this.abortController.signal,
          });
        }
      } catch (err: any) {
        // The in-flight call was deliberately aborted by cancel()/
        // stopCurrentTask(), not a real provider failure — fall through to
        // the loop's own exit instead of reporting it as one. Checked
        // before the retryable-fallback branch below: a provider that
        // reports an abort as some generic retryable error must not
        // trigger a fallback retry for a task the user just asked to stop.
        if (this.cancelled || this.stopRequested) break;
        if (err instanceof ProviderChatError && err.retryable && this.opts.fallbackProviders?.length) {
          if (streamedAnything) yield { type: "stream.reset" };
          const next = this.opts.fallbackProviders.shift()!;
          const fromLabel = this.opts.providerLabel ?? "the current provider";
          yield { type: "status", message: `${fromLabel} hit a rate limit — retrying on ${next.label}...` };
          this.opts.provider = next.provider;
          this.opts.model = next.model;
          this.opts.providerLabel = next.label;
          continue;
        }
        this.state = "FAILED";
        yield { type: "error", message: `Model provider error: ${err.message}` };
        yield { type: "done", success: false, summary: "Provider error." };
        return;
      }

      if (!this.gpuStatusReported) {
        this.gpuStatusReported = true;
        const gpuStatus = (this.opts.provider as { gpuStatus?: string }).gpuStatus;
        if (typeof gpuStatus === "string") yield { type: "status", message: gpuStatus };
      }

      // Reported unconditionally whenever the provider's response carries
      // real token counts (only AnthropicProvider does today) — the call
      // already happened and already cost whatever it cost by this point,
      // regardless of whether planFirst is about to gate what happens next
      // or whether this turn is final or a tool_calls turn.
      if (response.usage) {
        yield { type: "usage", model: this.opts.model, inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens };
      }

      // User-reported UX finding: a small GGUF model mis-flagging its own
      // <tool_call> control token streams what looks like prose, which
      // then vanishes (embeddedLlama.ts's stream.reset) the instant a
      // tool card appears in its place — with nothing explaining why.
      // AssistantTurn.recoveredFromTextFallback (set only by
      // embeddedLlama.ts's tryParseFallbackToolCall recovery path) is
      // the one signal that this just happened; surfacing it here means
      // this works for both chat() and chatStream(), since both run
      // through fromLlamaResult.
      if (response.turn.type === "tool_calls" && response.turn.recoveredFromTextFallback) {
        yield { type: "status", message: "Recovered a tool call the model didn't flag correctly — continuing normally." };
      }

      // Holds the task's very first turn for approval before any of it
      // runs — deliberately not a separate "plan-only, don't call tools
      // yet" turn: prompting a model to withhold tool calls proved
      // unreliable elsewhere in this file (see the corrective-nudge
      // comment below), so instead of fighting that, this intercepts
      // whatever the model naturally proposes first — a batch of tool
      // calls, or a direct text answer — and shows exactly that as the
      // plan. Approving falls through to process this SAME response
      // normally (no re-fetch); rejecting ends the task with nothing
      // executed and nothing added to history. Only gates turn 1 — once
      // a task's plan is approved, its later turns are ungated.
      if (this.opts.planFirst && !this.planProposedThisTask) {
        this.planProposedThisTask = true;
        const plan: ProposedPlan =
          response.turn.type === "tool_calls"
            ? { kind: "tool_calls", toolCalls: response.turn.toolCalls, content: response.turn.content }
            : { kind: "text", content: response.turn.content };
        yield { type: "plan.proposed", plan };
        const approved = this.opts.onPlanApprovalNeeded ? await this.opts.onPlanApprovalNeeded(plan) : false;
        if (!approved) {
          // A deliberate user decision, not an error — same "declined,
          // not failed" spirit as a cancelled task, hence this state
          // rather than FAILED (reserved for real errors elsewhere in
          // this loop: max-turns-exceeded, a provider error).
          this.state = "CANCELLED";
          yield { type: "done", success: false, summary: "Plan rejected — nothing was changed." };
          return;
        }
      }

      if (response.turn.type === "final") {
        const outcome = yield* this.handleFinalTurn(response.turn, task);
        if (outcome === "next-turn") continue;
        return;
      }

      // tool_calls branch
      this.messages.push({
        role: "assistant",
        content: response.turn.content ?? "",
        tool_calls: response.turn.toolCalls,
      });
      // Tool-call ids aren't guaranteed unique across turns (the embedded
      // provider mints them as call_0, call_1, ... reset per turn), so the
      // backfill below must only look at replies pushed for *this* turn —
      // scanning the whole history would treat a same-numbered id answered
      // in an earlier turn as already answering this turn's call too.
      const turnRepliesStart = this.messages.length;

      for (const rawCall of response.turn.toolCalls) {
        if (this.cancelled || this.stopRequested) break;
        yield* this.executeToolCall(rawCall);
      }

      // If cancellation broke the loop above before every tool call got a
      // reply, the assistant message already pushed for this turn still
      // references all of response.turn.toolCalls — an unanswered
      // tool_calls entry makes the persisted history invalid for a strict
      // provider (Anthropic rejects tool_use with no matching tool_result)
      // if this session is ever resumed. Backfill a synthetic reply for
      // anything left unanswered, looking only at this turn's own replies.
      const answeredCallIds = new Set(
        this.messages
          .slice(turnRepliesStart)
          .filter((m) => m.role === "tool" && m.tool_call_id)
          .map((m) => m.tool_call_id)
      );
      for (const call of response.turn.toolCalls) {
        if (answeredCallIds.has(call.id)) continue;
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify({ ok: false, error: "Cancelled before execution." }),
        });
      }

      this.turn++;
      this.state = "THINKING";
    }

    this.state = "CANCELLED";
    yield { type: "done", success: false, summary: "Cancelled by user." };
  }

  /**
   * Runs ONE tool call from the model: resolves an edit, evaluates the permission, asks the user when
   * needed, runs the hooks and the tool, and appends the tool reply to the conversation. A call that
   * ends early (denied, rejected, blocked, failed to resolve) returns after it has pushed its own reply,
   * so the caller only has to move on to the next call.
   */
  private async *executeToolCall(rawCall: ToolCall): AsyncGenerator<AgentEvent> {
    // An edit_file call carrying old_string/new_string instead of content
    // is resolved to a full content HERE, before permission evaluation or
    // diff computation ever see it — both of those (and the tool's own
    // execute()) only ever need to understand one shape of edit_file call,
    // the existing full-content one. Resolution fails CLOSED: a missing
    // file or an ambiguous/absent old_string match is reported as a tool
    // error with no permission prompt, never silently falls back to some
    // other behavior.
    const resolution = await this.resolveEditFileCall(rawCall);
    if (!resolution.ok) {
      yield { type: "tool.start", call: rawCall };
      const result = { ok: false as const, output: null, error: resolution.error };
      yield { type: "tool.result", call: rawCall, result };
      this.messages.push({
        role: "tool",
        tool_call_id: rawCall.id,
        name: rawCall.name,
        content: JSON.stringify(result),
      });
      return;
    }
    const call = resolution.call;
    const tool = this.opts.tools.get(call.name);
    if (!tool) {
      // Live-tested regression (see loadSkill.ts's doc comment): a
      // model imitating the auto-injected load_skill pattern it just
      // saw in its OWN history gets a graceful, VISIBLE answer here
      // — unlike a genuine unknown-tool hallucination (silent, no
      // events, below), this case is worth showing: if a model does
      // end up calling it, the user should be able to see that
      // happened and what it got back, not have it vanish into the
      // message history with no trace. load_skill is deliberately
      // never registered in the tool registry, so a model never
      // sees it as an option to choose on a task where no skill
      // matched at all (the actual cause of the regression this
      // replaced).
      if (call.name === "load_skill") {
        const result = { ok: true, output: { message: LOAD_SKILL_FALLBACK_MESSAGE } };
        yield { type: "tool.start", call };
        yield { type: "tool.result", call, result };
        this.messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: JSON.stringify(result),
        });
        return;
      }
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: `Unknown tool: ${call.name}` }),
      });
      return;
    }

    // No real workspace was ever chosen (see hasWorkspace's doc comment
    // on AgentSessionOptions) — refuse outright, before any diff is
    // computed or approval is offered. READ tools (read_file,
    // list_directory, grep) still work: they're harmless without a
    // real project root and the demo UI already relies on them
    // (e.g. list_directory) answering fine with no workspace selected.
    // "remember" writes only the person's own memory folder, not the workspace, so it works in a chat-only session too. It still asks first.
    // The tools that read files are refused too: with no folder chosen the workspace is the
    // person's home folder, and the model could read, list and search all of it with no question asked.
    const readsFiles = FILE_READ_TOOLS.has(call.name);
    if (((tool.permission !== "READ" && call.name !== "remember") || readsFiles) && this.opts.hasWorkspace === false) {
      this.noFolderRefusedThisTask = true;
      yield { type: "permission.request", call, decision: "DENY" };
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({
          ok: false,
          error: readsFiles
            ? "No folder is open, so I cannot look at your files. Choose a folder (top of the composer) first."
            : "No workspace is open — choose a folder (top of the composer) before I can edit files or run commands.",
        }),
      });
      return;
    }

    if (call.name === "read_file" && typeof call.arguments.path === "string") {
      this.readPaths.add(call.arguments.path);
    }
    // One checkpoint per task, taken before the FIRST tool call this
    // task that isn't pure READ — regardless of what decision that call
    // ends up getting (ALLOW/ASK/DENY), same principle as the diff
    // above: capture proactively, before the outcome is known, so it's
    // already in place if the call (or a later one this same task)
    // does end up allowed. A task that only ever reads never takes one.
    if (!this.checkpointAttemptedThisTask && tool.permission !== "READ") {
      this.checkpointAttemptedThisTask = true;
      const hash = await createCheckpoint(this.opts.workspaceRoot);
      if (hash) {
        this.checkpointHash = hash;
        yield { type: "checkpoint.created", checkpointHash: hash };
      } else {
        // Functional-correctness audit finding (agent core High #2):
        // this task is about to write real changes (that's why a
        // checkpoint was attempted at all), but the attempt itself
        // failed — leaving the PREVIOUS task's hash in place would
        // make "revert this task" silently discard that earlier
        // task's work too, with a success message that's factually
        // wrong about what got reverted. Clearing it makes the revert
        // affordance correctly unavailable for this task instead.
        this.checkpointHash = null;
      }
    }

    const { decision, canRemember, commandText } = await this.decidePermission(call, tool);
    const diff = await this.computeEditDiffForCall(call);
    yield { type: "permission.request", call, decision, ...(diff ? { diff } : {}), ...(canRemember ? { canRemember } : {}) };

    if (decision === "DENY") {
      if (tool.permission === "WRITE") this.wroteThisTask = true;
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: "Permission denied by policy." }),
      });
      return;
    }

    let effectiveCall = call;
    if (decision === "ASK") {
      const approved = yield* this.askForApproval(call, tool, diff, canRemember, commandText);
      if (!approved) return;
      effectiveCall = approved;
    }

    // The user's before_tool hooks have the last word on a call that is otherwise about to run.
    const hookVerdict = await runBeforeHooks(this.hooks, effectiveCall, this.opts.workspaceRoot, { signal: this.abortController?.signal });
    if (hookVerdict.blocked) {
      if (tool.permission === "WRITE") this.wroteThisTask = true;
      yield { type: "status", message: `Your hook blocked ${call.name}: ${hookVerdict.message}` };
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: toolResultText({ ok: false, error: `Blocked by the user's hook: ${hookVerdict.message}` }, this.resultBudgetChars()),
      });
      return;
    }

    this.state = "EXECUTING_TOOL";
    if (call.name === "delegate_task") yield { type: "status", message: "Starting a helper with a fresh context. It can only read and search files." };
    if (call.name === "delegate_tasks") yield { type: "status", message: "Starting helpers that run at the same time. They can only read and search files." };
    if (call.name === "delegate_work") yield { type: "status", message: "Starting a helper that may change files. Its changes ask for approval in the same way as mine." };
    this.modelToolCallsThisTask++;
    this.toolArgsTextThisTask += `${JSON.stringify(effectiveCall.arguments)}\n`;
    yield { type: "tool.start", call };
    const running = tool.execute(effectiveCall.arguments, {
      workspaceRoot: this.opts.workspaceRoot,
      maxResultChars: this.resultBudgetChars(),
      getGithubToken: this.opts.getGithubToken,
      memoryDir: this.opts.memoryDir,
      hasWorkspace: this.hasChosenWorkspace(),
      runSubagent: (task, role, options) => this.runSubagent(task, role, options),
      background: this.background,
      log: (msg) => {
        /* forwarded via tool.result event below */
        void msg;
      },
    });
    // A helper's model calls cost tokens like any other: report them. A helper that may change
    // files also shows its calls and its approval requests, as they happen, so they can be answered.
    yield* this.pumpHelperEvents(running);
    const result = await running;
    yield { type: "tool.result", call, result };
    yield* this.recordToolOutcome(call, effectiveCall, tool, result);

    const hookNotes = await runAfterHooks(this.hooks, effectiveCall, result, this.opts.workspaceRoot, { signal: this.abortController?.signal });
    for (const note of hookNotes) yield { type: "status", message: `Your hook after ${call.name}: ${note}` };

    this.messages.push({
      role: "tool",
      tool_call_id: call.id,
      name: call.name,
      content: toolResultText(hookNotes.length > 0 ? { ...result, hook_output: hookNotes } : result, this.resultBudgetChars()),
    });
  }

  /**
   * What to do with a reply that has no tool calls: ask again after an empty reply, nudge a model that
   * described a change instead of making it, run the automatic checks, or accept the answer and finish.
   * Returns "next-turn" when the main loop should ask the model again, and "end" when the task is over.
   */
  private async *handleFinalTurn(turn: Extract<ChatResponse["turn"], { type: "final" }>, task: string): AsyncGenerator<AgentEvent, "next-turn" | "end"> {
    // Runtime-enforced correction, same principle as autoReadNamedFiles
    // above: prompt wording alone proved unreliable at stopping a small
    // local model from answering a "create/build/design X" task with
    // the code written out in prose instead of real edit_file calls
    // (verified live — the model repeated this exact failure even with
    // an explicit system-prompt rule against it). Retried up to
    // MAX_CORRECTIVE_NUDGE_ATTEMPTS times (not just once — a single
    // nudge verified live as still sometimes ignored by a reluctant
    // model, which then complied on a later attempt), and only when
    // the model never even tried to write — if it tried and got
    // denied, that's a real policy decision to respect, not this
    // failure mode.
    // An empty reply is not an answer. A real small model returned
    // one when its context was full, and the task was reported as a
    // success with nothing shown. Free some context and ask once
    // more; a second empty reply ends the task with a clear message.
    if (turn.content.trim() === "") {
      // Work is left undone: say which, instead of the general "continue" nudge.
      const unfinished = this.takeUnfinishedWorkNudge(task);
      if (unfinished) {
        this.messages.push({ role: "user", content: unfinished.nudge + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
        yield { type: "status", message: unfinished.status };
        this.turn++;
        this.state = "THINKING";
        return "next-turn";
      }
      if (!this.emptyReplyRetriedThisTask) {
        this.emptyReplyRetriedThisTask = true;
        yield { type: "status", message: "The model gave an empty reply. Trying once more." };
        yield* this.compactIfNeeded(true);
        if (this.cancelled || this.stopRequested) return "end";
        // The same history gives the same empty reply from a local
        // model (seen with a real 1.5B model after two file reads),
        // so the retry says what to do next.
        this.messages.push({ role: "user", content: emptyReplyNudge(task) });
        this.turn++;
        this.state = "THINKING";
        return "next-turn";
      }
      this.state = "COMPLETED";
      if (this.modelToolCallsThisTask > 0 && this.lastCommandFailedThisTask) {
        // Seen with a real 1.5B model: a wrong edit, a failed test run, then silence.
        yield {
          type: "done",
          success: false,
          summary: "The model stopped without an answer, and the last command it ran failed. Check the steps above: the task is probably not done.",
        };
      } else if (this.modelToolCallsThisTask > 0) {
        // The work was done with tools; only the closing message is missing.
        const closing = "The work is done, but the model gave no closing message. Check the steps above.";
        this.messages.push({ role: "assistant", content: closing });
        yield { type: "text", text: closing };
        yield { type: "done", success: true, summary: closing };
      } else {
        yield {
          type: "done",
          success: false,
          summary: "The model returned an empty reply two times. The conversation can be too long for this model. Start a new session, or use /compact, and ask again.",
        };
      }
      return "end";
    }

    // A reply that ends by saying what it will do next, with no tool
    // call, is not an answer. The model is asked to continue, a few times at most for each task.
    if (this.announcedActionNudgesThisTask < MAX_ANNOUNCED_ACTION_NUDGES && (announcesActionWithoutDoingIt(turn.content) || endsWithUnrunToolCall(turn.content, this.opts.tools.toSchema().map((t) => t.name)))) {
      this.announcedActionNudgesThisTask++;
      this.messages.push({ role: "assistant", content: turn.content });
      this.messages.push({ role: "user", content: ANNOUNCED_ACTION_NUDGE + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
      yield { type: "status", message: "The model said what it would do next but did not do it. Asking it to continue." };
      this.turn++;
      this.state = "THINKING";
      return "next-turn";
    }

    // "I can't access your files" before any tool was tried: the model has file tools, so it
    // is sent back once to use them. After a tool call the refusal may be true, so it is left.
    const refusedAccess = refusesFileAccess(turn.content);
    if (this.noAccessNudgesThisTask < 1 && this.modelToolCallsThisTask === 0 && this.opts.hasWorkspace !== false && (refusedAccess || (this.permissions.getMode() !== "PLAN" && refusesCapability(turn.content)))) {
      this.noAccessNudgesThisTask++;
      this.messages.push({ role: "assistant", content: turn.content });
      this.messages.push({ role: "user", content: (refusedAccess ? NO_ACCESS_NUDGE : CAPABILITY_NUDGE) + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
      yield { type: "status", message: refusedAccess ? "The model said it cannot reach your files, but it has file tools and has not tried them. Asking it to look." : "The model said it cannot do this, but it has the tools and has not tried them. Asking it to try." };
      this.turn++;
      this.state = "THINKING";
      return "next-turn";
    }

    // An answer that names files which do not exist: the model made the names up
    // (small models do this even after listing the folder). A path the user or the
    // model's own tool calls named is not counted. It is sent back, a few times at most.
    if (this.ungroundedNudgesThisTask < MAX_UNGROUNDED_NUDGES && this.opts.hasWorkspace !== false) {
      const missing = await missingPathsNamedIn(turn.content, `${task}\n${this.toolArgsTextThisTask}`, this.opts.workspaceRoot, { bareNames: asksAboutThisProject(task) });
      if (missing.length > 0) {
        this.ungroundedNudgesThisTask++;
        // The invented answer is not kept: a small model copies its own earlier text instead of the files.
        this.messages.push({ role: "assistant", content: UNGROUNDED_ANSWER_PLACEHOLDER });
        this.messages.push({ role: "user", content: ungroundedPathsNudge(missing, await closestRealPaths(missing, this.opts.workspaceRoot)) + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
        yield { type: "status", message: "The answer named files that do not exist, and the model has not looked at the project. Asking it to check." };
        this.turn++;
        this.state = "THINKING";
        return "next-turn";
      }
    }

    // A task with numbered steps, or a list of files, where something named was never changed: the
    // model did the first part and stopped (seen with a 3B model, which also said it had done it all).
    const unfinished = this.takeUnfinishedWorkNudge(task);
    if (unfinished) {
      this.messages.push({ role: "assistant", content: turn.content });
      this.messages.push({ role: "user", content: unfinished.nudge + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
      yield { type: "status", message: unfinished.status };
      this.turn++;
      this.state = "THINKING";
      return "next-turn";
    }

    // An answer that shows code from a real project file the model never read is written
    // from memory, so it is wrong in the details (seen with a 3B model). The same holds for a
    // question about "this project": the 3B model saw retry.js in a folder listing, never opened
    // it, and answered "three attempts, 10 seconds" (the file says 4 and 250 ms). It is sent back once.
    if (this.unreadFileNudgesThisTask < 1 && this.opts.hasWorkspace !== false && (containsFencedCode(turn.content) || asksAboutThisProject(task))) {
      const unread = (await existingPathsNamedIn(turn.content, this.opts.workspaceRoot)).filter((p) => !this.readPaths.has(p) && !this.groundedTextThisTask.includes(p));
      if (unread.length > 0) {
        this.unreadFileNudgesThisTask++;
        this.messages.push({ role: "assistant", content: UNGROUNDED_ANSWER_PLACEHOLDER });
        this.messages.push({ role: "user", content: unreadFileNudge(unread) + (this.opts.provider.recoversTextToolCalls === true ? ANY_TOOL_TEXT_FORM : "") });
        yield { type: "status", message: "The answer shows code from a file the model has not read. Asking it to read the file first." };
        this.turn++;
        this.state = "THINKING";
        return "next-turn";
      }
    }

    // With no folder open every write is refused, so asking the model to try again cannot work. The
    // person is told the real reason instead (below, after the answer is shown).
    const needsFolder = this.opts.hasWorkspace === false && taskImpliesCreation(task) && (this.noFolderRefusedThisTask || containsFencedCode(turn.content));
    if (
      !needsFolder &&
      this.correctiveNudgeAttemptsThisTask < MAX_CORRECTIVE_NUDGE_ATTEMPTS &&
      !this.wroteThisTask &&
      taskImpliesCreation(task) &&
      containsFencedCode(turn.content)
    ) {
      this.correctiveNudgeAttemptsThisTask++;
      this.messages.push({ role: "assistant", content: turn.content });
      this.messages.push({ role: "user", content: correctiveNudgeMessage(this.correctiveNudgeAttemptsThisTask, this.opts.provider.recoversTextToolCalls === true) });
      yield {
        type: "status",
        message: `Turn produced code without writing it — nudging the model to call edit_file instead (attempt ${this.correctiveNudgeAttemptsThisTask}/${MAX_CORRECTIVE_NUDGE_ATTEMPTS}).`,
      };
      this.turn++;
      this.state = "THINKING";
      return "next-turn";
    }

    this.messages.push({ role: "assistant", content: turn.content });
    yield { type: "text", text: turn.content };
    if (needsFolder) yield { type: "status", message: NO_FOLDER_NOTE };

    // The checks above ran out and the answer still names files that do not exist: show the
    // answer, but say plainly that it may be guessing, so nobody builds on invented file names.
    if (this.ungroundedNudgesThisTask >= MAX_UNGROUNDED_NUDGES && this.opts.hasWorkspace !== false) {
      const stillMissing = await missingPathsNamedIn(turn.content, `${task}\n${this.toolArgsTextThisTask}`, this.opts.workspaceRoot, { bareNames: asksAboutThisProject(task) });
      if (stillMissing.length > 0) {
        yield { type: "status", message: ungroundedWarning(stillMissing) };
      }
    }

    // The nudges ran out and part of the task is still undone: say so plainly. The answer above may claim that all of it is done.
    if (this.opts.hasWorkspace !== false) {
      const leftSteps = this.anyWriteSucceededThisTask ? unfinishedSteps(task, this.changedPathsThisTask).map((x) => `step ${x.number}`) : [];
      const left = leftSteps.length > 0 ? leftSteps : unfinishedFiles(task, this.changedPathsThisTask);
      if (left.length > 0) yield { type: "status", message: `Not everything the task names was changed: ${left.join(", ")}. The answer above may say otherwise. Check these, or send them as a new task.` };
    }

    if (this.writeSucceededSinceLastVerify) {
      this.writeSucceededSinceLastVerify = false;
      const verified = yield* this.autoVerifyAfterEdit();
      if (verified) {
        this.turn++;
        this.state = "THINKING";
        return "next-turn";
      }
    }

    this.state = "COMPLETED";
    // A task whose corrective nudge fired at least once (the model was
    // explicitly told to call edit_file instead of describing files)
    // and which STILL never got a single successful write this task
    // didn't actually do what it claimed — verified live: a small model
    // can apologize in prose right back instead of complying, and that
    // used to still report success:true with nothing ever written.
    if (needsFolder && this.noFolderRefusedThisTask) {
      yield { type: "done", success: false, summary: `Nothing was changed. ${NO_FOLDER_NOTE}` };
      return "end";
    }
    const nudgeFailedToProduceAWrite = this.correctiveNudgeAttemptsThisTask > 0 && !this.anyWriteSucceededThisTask;
    yield nudgeFailedToProduceAWrite
      ? {
          type: "done",
          success: false,
          summary: "The model described changes but never actually wrote them, even after being asked to. Nothing was changed.",
        }
      : { type: "done", success: true, summary: turn.content };
    return "end";
  }

  /**
   * Decides what happens to one tool call under the current permission mode: ALLOW, ASK or DENY. Starts
   * from the mode's own rule, then applies the overrides: an unread file is never auto-edited, a verify
   * command already approved this task, a command the person chose to always allow, and an unprompted
   * write that must be reported first. `canRemember` says the approval card may offer "always allow".
   */
  private async decidePermission(call: ToolCall, tool: Tool): Promise<{ decision: PermissionDecision; canRemember: boolean; commandText: string | null }> {
    let decision = this.permissions.evaluate(call, tool.permission, this.opts.workspaceRoot);
    if (
      decision === "ALLOW" &&
      call.name === "edit_file" &&
      typeof call.arguments.path === "string" &&
      !this.readPaths.has(call.arguments.path)
    ) {
      // A model can fabricate a whole-file rewrite instead of grounding in the
      // real content — never let that auto-apply unreviewed, even in modes that
      // otherwise auto-allow writes.
      decision = "ASK";
    }
    // Final review Critical #2: permissions.ts's own evaluate() always
    // returns ASK for a PROJECT_SCRIPT command (running a repo's own
    // test runner) — this is the once-per-task override that lets a
    // MODEL-issued run_command("npm test") stop asking after the
    // first approval this task, same memo autoVerifyAfterEdit shares
    // below. Without this, the model's own direct call was the one
    // path the original H3 fix never covered.
    //
    // Code-review finding (see projectScriptApprovedThisTask's own doc
    // comment): this used to gate on classifyCommand's PROJECT_SCRIPT
    // *category* plus hasShellMetacharacters/hasEscapingArguments —
    // which stops shell-metacharacter injection ("npm test; rm -rf ~")
    // but not flag injection ("npm test --script-shell=./x.sh",
    // "pytest -p evilplugin"), both of which classify as PROJECT_SCRIPT
    // with no metacharacters and no escaping-argument shape. Requiring
    // an exact match against KNOWN_VERIFY_COMMANDS instead closes that
    // gap outright — a flag-injected variant simply isn't an exact
    // match, full stop, regardless of what shape the injection takes.
    if (decision === "ASK" && call.name === "run_command" && this.projectScriptApprovedThisTask && this.isApprovedVerifyCommand(String(call.arguments.command ?? ""))) {
      decision = "ALLOW";
    }
    // A remembered command skips the prompt. Only ASK is lifted, so
    // read-only mode's DENY stands, and a destructive command asks
    // every time even if a rule somehow names it.
    const commandText = call.name === "run_command" && typeof call.arguments.command === "string" ? call.arguments.command.trim() : null;
    const rememberable = commandText !== null && isRememberableCommand(commandText);
    if (decision === "ASK" && rememberable && !this.appliedWriteWithoutPrompt && this.canUseCommandRules() && this.allowedCommands.has(commandText)) {
      decision = "ALLOW";
    }
    if (decision === "ALLOW" && tool.permission === "WRITE") {
      // Reported for every unprompted change, not only the first:
      // another session may have stored a new rule since the last one.
      // The caller clears the workspace's stored rules for all sessions.
      try {
        await this.opts.onUnpromptedWrite?.();
        this.appliedWriteWithoutPrompt = true;
      } catch (err: any) {
        // The rules could not be cleared, so this change must not go
        // through unseen: ask for it instead.
        console.warn(`[permissions] could not clear the workspace's command rules, asking for this change instead: ${err?.message ?? err}`);
        decision = "ASK";
      }
    }
    const canRemember = decision === "ASK" && rememberable && this.canUseCommandRules();
    return { decision, canRemember, commandText };
  }

  /**
   * Asks the person to approve a call, and applies what they answered: remembers a command, and, for a
   * partly approved edit, rewrites the call to the approved hunks only. Returns the call to run, or null
   * when the call was rejected or could not be applied (its reply is already in the conversation).
   */
  private async *askForApproval(call: ToolCall, tool: Tool, diff: Change[] | undefined, canRemember: boolean, commandText: string | null): AsyncGenerator<AgentEvent, ToolCall | null> {
    let effectiveCall = call;
    const response = this.opts.onApprovalNeeded ? await this.opts.onApprovalNeeded(call) : { approved: false };
    if (!response.approved) {
      if (tool.permission === "WRITE") this.wroteThisTask = true;
      this.messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: JSON.stringify({ ok: false, error: "User rejected this action." }),
      });
      return null;
    }
    // Only an exact KNOWN_VERIFY_COMMANDS match sets the memo —
    // approving a flag-carrying variant once (e.g. "npm test
    // --coverage") does NOT unlock "don't ask again" for anything,
    // the same narrow trust boundary isApprovedVerifyCommand()
    // enforces everywhere else.
    if (call.name === "run_command" && this.isApprovedVerifyCommand(String(call.arguments.command ?? ""))) {
      this.projectScriptApprovedThisTask = true;
    }
    if (response.remember && canRemember && commandText !== null) {
      this.allowedCommands.add(commandText);
      try {
        await this.opts.onCommandRemembered?.(commandText);
      } catch (err: any) {
        console.warn(`[permissions] could not store the "always allow" rule: ${err?.message ?? err}`);
      }
    }
    // A genuinely PARTIAL hunk selection rewrites the arguments actually
    // handed to tool.execute below — the model's own turn history (the
    // assistant message with its original tool_calls, already pushed
    // above the per-call loop) is never touched. A full approval (no
    // approvedHunkIds, or one covering every hunk) leaves effectiveCall
    // exactly equal to call — byte-for-byte today's existing behavior.
    if (call.name === "edit_file" && diff && response.approvedHunkIds) {
      const segments = groupDiffIntoSegments(diff);
      const allHunkIds = new Set(segments.filter((s) => s.kind === "hunk").map((s) => (s.kind === "hunk" ? s.id : -1)));
      const approvedSet = new Set(response.approvedHunkIds);
      const isPartial = [...allHunkIds].some((id) => !approvedSet.has(id));
      if (isPartial) {
        // diff is only ever set (see computeEditDiffForCall) once
        // call.arguments.path is already confirmed to be a string, so
        // this branch is structurally unreachable today — it exists so
        // that IF that invariant is ever violated, a partial selection
        // fails CLOSED (denies the call) instead of silently falling
        // through to executing the model's full, unapproved content.
        if (typeof call.arguments.path !== "string") {
          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: JSON.stringify({ ok: false, error: "Could not determine which content to write for a partial approval." }),
          });
          return null;
        }
        const mergedContent = applyHunkSelection(segments, approvedSet);
        effectiveCall = { ...call, arguments: { ...call.arguments, content: mergedContent } };
        yield {
          type: "status",
          message: `Applying ${approvedSet.size} of ${allHunkIds.size} proposed changes to ${call.arguments.path} — the rest were left as-is.`,
        };
      }
    }
    return effectiveCall;
  }

  /** What a finished tool call changes in this session's own bookkeeping, and what the person is told about it. */
  private async *recordToolOutcome(call: ToolCall, effectiveCall: ToolCall, tool: Tool, result: ToolResult): AsyncGenerator<AgentEvent> {
    if (call.name === "run_command") this.lastCommandFailedThisTask = !result.ok;
    if (result.ok && call.name === "grep") this.groundedTextThisTask += `${JSON.stringify(result.output)}\n`;
    if (result.ok && (call.name === "edit_file" || call.name === "delete_file") && typeof effectiveCall.arguments.path === "string") this.changedPathsThisTask.add(effectiveCall.arguments.path);
    if (result.ok && call.name === "delegate_work") for (const f of (result.output as { changedFiles?: string[] } | null)?.changedFiles ?? []) this.changedPathsThisTask.add(f);
    if (result.ok && (call.name === "edit_file" || call.name === "delete_file")) this.groundedTextThisTask += `${JSON.stringify(effectiveCall.arguments.path ?? "")}\n`;
    if (call.name === "delegate_work" && result.ok) {
      const files = (result.output as { changedFiles?: string[] } | null)?.changedFiles ?? [];
      yield { type: "status", message: `The helper finished. It changed ${files.length} ${files.length === 1 ? "file" : "files"}.` };
    }
    if (call.name === "delegate_task" && result.ok) {
      const steps = (result.output as { toolCalls?: number } | null)?.toolCalls ?? 0;
      yield { type: "status", message: `The helper finished after ${steps} file ${steps === 1 ? "lookup" : "lookups"}.` };
    }
    // A write that actually succeeded clears any earlier denial's grace
    // period — the model has now demonstrably completed a real write
    // this task, so a LATER final turn describing yet more files in
    // prose deserves a fresh nudge, not leftover suppression from an
    // unrelated earlier denial.
    if (tool.permission === "WRITE" && result.ok) {
      this.wroteThisTask = false;
      this.anyWriteSucceededThisTask = true;
      this.writeSucceededSinceLastVerify = true;
    }
  }
}
