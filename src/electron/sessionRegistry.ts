import { loadHooks } from "../hooks.js";
import { resolveSlashCommand } from "../slashCommands.js";
import { commitCommands, fallbackCommitMessage, sanitizeCommitMessage } from "../commitCommand.js";
import { formatMemoryForPrompt, loadMemory } from "../memory.js";
import { listExtraFolders } from "../extraFolders.js";
import { addAllowedCommand, clearAllowedCommands, listAllowedCommands } from "../commandRules.js";
import crypto from "node:crypto";
import os from "node:os";
import { AgentSession } from "../agent.js";
import { defaultToolRegistry } from "../toolRegistry.js";
import { OpenAICompatibleProvider } from "../providers/openaiCompatible.js";
import { EmbeddedLlamaProvider } from "../providers/embeddedLlama.js";
import { AnthropicProvider } from "../providers/anthropicProvider.js";
import { OpenAIProvider } from "../providers/openaiProvider.js";
import { GeminiProvider } from "../providers/geminiProvider.js";
import { FreellmapiProxyProvider } from "../providers/freellmapiProxy.js";
import { isEmbeddedModelId } from "../models.js";
import { saveSession, deleteSession, loadSessionRecord, listSessions, searchSessions, addPendingDelete, removePendingDelete, type SessionRecord, type PersistedProviderConfig, type SessionIndexEntry } from "../sessionStore.js";
import { uploadSession as driveUploadSession, deleteRemoteSession as driveDeleteRemoteSession, DriveScopeError } from "../cloudSync.js";
import type { AgentEvent, AttachedImage, AttachedText, ChatMessage, ModelProvider, PermissionMode, PermissionResponse, Tool } from "../types.js";
import { isEphemeralStreamEvent } from "../types.js";
import { revertToCheckpoint } from "../checkpoints.js";
import { getChanges, type FileChangeWithDiff } from "../changesSince.js";
import { resolveFallbackOrder, DEFAULT_MODEL_BY_KIND as DEFAULT_MODEL_BY_CLOUD_KIND, type CloudProviderKind } from "./providerFallback.js";
import type { StorageCrypto } from "./googleAuth.js";

export type ProviderConfig =
  | { kind: "openai-compatible"; baseUrl: string; model: string }
  | { kind: "embedded"; size: string }
  | { kind: "anthropic"; apiKey?: string; model?: string }
  | { kind: "openai"; apiKey?: string; model?: string }
  | { kind: "gemini"; apiKey?: string; model?: string }
  | { kind: "freellmapi"; userDataDir?: string };

const CLOUD_LABEL_BY_KIND: Record<CloudProviderKind, string> = {
  anthropic: "Claude",
  openai: "OpenAI",
  gemini: "Gemini",
};

export interface SessionConfig {
  /** Omit to chat without file access — defaults to the home directory. */
  workspaceRoot?: string;
  provider: ProviderConfig;
  mode: PermissionMode;
  /** When true, every task's first turn is held for approval before executing — see AgentSessionOptions.planFirst. Omitted/false preserves today's behavior. */
  planFirst?: boolean;
}

export type ModelDownloadProgress = { totalSize: number; downloadedSize: number };

/** Everything needed to resume a previously-saved session with full context, reusing its original id. */
export interface ResumePayload {
  sessionId: string;
  initialMessages: ChatMessage[];
  priorEvents: AgentEvent[];
  title: string;
  createdAt: number;
  ownerEmail: string | null;
  /** Correctness audit finding (session High #2): without this, a resumed session always starts with no checkpoint — "Revert this task" silently disappears across an app restart. Null for a session that never took one. */
  checkpointHash: string | null;
  /** Final-review finding C3: the workspace checkpointHash was actually made in — startSession only restores the hash when this matches the workspace the session is about to run in (config.workspaceRoot below), refusing it outright otherwise rather than risking a revert against the wrong repo. See SessionRecord.checkpointWorkspaceRoot. */
  checkpointWorkspaceRoot: string | null;
}

/** Best-effort cloud sync wiring, supplied by main.ts. uploadSession/deleteRemoteSession default to the real Drive-backed implementations — tests override them directly instead of faking fetch. */
export interface CloudSyncConfig {
  getAccessToken: () => Promise<string | null>;
  onScopeError: () => void;
  uploadSession?: (accessToken: string, record: SessionRecord) => Promise<{ modifiedTime: string }>;
  deleteRemoteSession?: (accessToken: string, sessionId: string) => Promise<void>;
  /** Cheap, no-network read of the currently signed-in account's email (or null if signed out) — stamped onto every saved session as its owner, so the UI can later filter local history by account. */
  getOwnerEmail: () => Promise<string | null>;
}

interface SessionEntry {
  session: AgentSession;
  provider: ModelProvider;
  pendingApprovals: Map<string, (response: PermissionResponse) => void>;
  /** At most one pending plan approval per session (only turn 1 of a task is ever gated) — a mutable single-slot object rather than a Map, wired into AgentSession's onPlanApprovalNeeded before this entry exists (see startSession), same reason pendingApprovals is a pre-built Map rather than something attached after the fact. */
  pendingPlanApproval: { resolve: ((approved: boolean) => void) | null };
  /** The extra read-only folders of this session's workspace. The read tools look at `list` on every call, so a change applies at once. */
  extraFolders: { list: string[] };
  events: AgentEvent[];
  title: string | null;
  createdAt: number;
  deleted: boolean;
  /**
   * Code-review finding (Optional, type-design clarity): this is the
   * session's single mutual-exclusion lock, shared by runTask and
   * revertSessionCheckpoint — at most one of either may be in flight for a
   * session at a time (see each function's own doc comment for why they
   * race each other). The old name/type (`running: Promise<void> | null`)
   * made it look like "a task is running" when it also meant "a revert is
   * in progress," which silently misled stopTask (only meaningful against
   * an in-flight TASK) into treating either as the same thing. `kind` makes
   * the two explicit instead of leaving a caller to assume one from the
   * mere presence of a lock. Still awaited by finalizeEntry before
   * disposing the provider, so a model's native resources are never freed
   * while either is still in flight.
   */
  inFlightOperation: { kind: "task" | "revert"; promise: Promise<void> } | null;
  /** Fixed once at session creation (or carried over from a resumed session's prior record) — never re-derived from "whoever's currently signed in" on every save, so signing out or switching accounts mid-conversation can't silently strip ownership from an already-owned session. */
  ownerEmail: string | null;
  /** Fixed once at session creation — the provider/model never change for a live session's lifetime (editing either requires cancelSession + startSession(resume) instead, per updateLiveSessionSettings's own doc comment), so caching this here (rather than trying to derive it from the live ModelProvider instance, which has no clean way back to the original ProviderConfig "kind") is always accurate. Correctness audit finding (session High #1): persisted alongside mode/planFirst so resuming a session restores its real settings instead of silently falling back to a form's current defaults. */
  providerConfig: PersistedProviderConfig;
}

/** Strips the API key (if any) before caching/persisting — see PersistedProviderConfig's own doc comment for why a key never belongs here. */
function toPersistedProviderConfig(config: ProviderConfig): PersistedProviderConfig {
  switch (config.kind) {
    case "openai-compatible":
      return { kind: "openai-compatible", baseUrl: config.baseUrl, model: config.model };
    case "embedded":
      return { kind: "embedded", size: config.size };
    case "anthropic":
    case "openai":
    case "gemini":
      return { kind: config.kind, model: config.model };
    case "freellmapi":
      return { kind: "freellmapi" };
  }
}

export interface SessionRegistry {
  sessions: Map<string, SessionEntry>;
  sessionsDir: string;
  cloudSync?: CloudSyncConfig;
  /** Correctness audit finding (session Medium #4): fired whenever any session's pending permission/plan approval starts, gets answered, or is swept away (session cancelled/deleted) — lets main.ts rebroadcast agent:sessions-changed so the sidebar's "waiting for approval" indicator (see getSessionIdsWithPendingApproval) stays live even for a session with no tab currently open. */
  onPendingApprovalsChanged?: () => void;
  /** Where "always allow this command" rules are stored (see commandRules.ts). Undefined turns the feature off: nothing is loaded or stored. */
  commandRulesFilePath?: string;
  /** The user's own folder of custom slash commands (see slashCommands.ts). Undefined means built-in commands only. */
  commandsDir?: string;
  /** The user's own hook file (see hooks.ts). Undefined means no hooks. */
  hooksFilePath?: string;
  /** The user's own folder of saved memory (see memory.ts). Undefined turns memory off. */
  memoryDir?: string;
  agentsDir?: string;
  /** Where each workspace's extra read-only folders are stored (see extraFolders.ts). Undefined turns the feature off. Kept in the app's data folder, never in a project. */
  extraFoldersFile?: string;
}

/** Reads the extra folders of the session's current workspace again. A failed read leaves no folders, which is the safe side. */
async function reloadExtraFolders(registry: SessionRegistry, entry: SessionEntry): Promise<void> {
  const file = registry.extraFoldersFile;
  entry.extraFolders.list = file && entry.session.hasChosenWorkspace() ? await listExtraFolders(file, entry.session.getWorkspaceRoot()).catch(() => []) : [];
}

export function createSessionRegistry(
  sessionsDir: string,
  cloudSync?: CloudSyncConfig,
  onPendingApprovalsChanged?: () => void,
  commandRulesFilePath?: string,
  commandsDir?: string,
  hooksFilePath?: string,
  memoryDir?: string,
  agentsDir?: string
): SessionRegistry {
  return { sessions: new Map(), sessionsDir, cloudSync, onPendingApprovalsChanged, commandRulesFilePath, commandsDir, hooksFilePath, memoryDir, agentsDir };
}

/** Re-reads every live session's always-allowed commands from the rules file: after a rule is removed in settings, or after a session moves to another workspace. */
export async function reloadCommandRules(registry: SessionRegistry): Promise<void> {
  const file = registry.commandRulesFilePath;
  if (!file) return;
  for (const entry of registry.sessions.values()) {
    const workspaceRoot = entry.session.getWorkspaceRoot();
    const commands = await listAllowedCommands(file, workspaceRoot);
    // The session may have moved to another workspace while the file was
    // read. Its rules were cleared by that move: do not put the old ones back.
    if (entry.session.getWorkspaceRoot() === workspaceRoot) entry.session.setAllowedCommands(commands);
  }
}

/**
 * Correctness audit finding (session Medium #4): closing the tab for a
 * session with an in-flight permission or plan approval doesn't cancel
 * that approval — the task just sits there forever, waiting for a click
 * nothing can ever send again, with no record of this anywhere the user
 * would see it. Surfaces exactly which live sessions are in that state
 * right now, so callers (main.ts's agent:list-sessions) can flag them for
 * the sidebar, independent of whether any tab is open for them.
 */
export function getSessionIdsWithPendingApproval(registry: SessionRegistry): Set<string> {
  const ids = new Set<string>();
  for (const [id, entry] of registry.sessions) {
    if (entry.pendingApprovals.size > 0 || entry.pendingPlanApproval.resolve !== null) ids.add(id);
  }
  return ids;
}

export type SessionIndexEntryWithApproval = SessionIndexEntry & { waitingForApproval: boolean };

/**
 * Merges live waitingForApproval state onto a disk-backed session list —
 * a session can have a dangling, unanswerable approval with no tab open
 * for it at all, so this can't be derived from anything the renderer
 * already tracks per-tab.
 *
 * Final-review finding I4: a session's disk record is only ever written
 * once a task completes (persistSession) — a BRAND NEW session whose
 * very first task is still waiting on an approval has no disk record at
 * all yet, so flagging only EXISTING entries left it invisible no matter
 * what. Synthesizes a minimal row straight from the live registry for
 * exactly that case, filtered by the same owner (and, when `query` is
 * given, the same title-substring match) the disk-backed list already
 * applies, so it never leaks across accounts or defeats a search.
 */
export function withPendingApprovalEntries(registry: SessionRegistry, entries: SessionIndexEntry[], email: string | null, query?: string): SessionIndexEntryWithApproval[] {
  const pendingIds = getSessionIdsWithPendingApproval(registry);
  const flagged: SessionIndexEntryWithApproval[] = entries.map((e) => ({ ...e, waitingForApproval: pendingIds.has(e.id) }));
  const existingIds = new Set(entries.map((e) => e.id));
  const trimmedQuery = query?.trim().toLowerCase();
  for (const id of pendingIds) {
    if (existingIds.has(id)) continue;
    const liveEntry = registry.sessions.get(id);
    if (!liveEntry || liveEntry.ownerEmail !== email) continue;
    const title = liveEntry.title ?? "(untitled)";
    if (trimmedQuery && !title.toLowerCase().includes(trimmedQuery)) continue;
    flagged.push({ id, title, updatedAt: liveEntry.createdAt, ownerEmail: liveEntry.ownerEmail, waitingForApproval: true });
  }
  return flagged;
}

/**
 * The session list the sidebar shows for whoever is signed in now. A signed-out
 * user (email null) sees the sessions made while signed out, and a signed-in
 * user sees that account's sessions. It used to return nothing when signed out.
 * The Google sign-in button has been hidden since 2026-10-17, so almost nobody
 * could sign in, and nobody saw any history.
 */
export async function listVisibleSessions(registry: SessionRegistry, sessionsDir: string, email: string | null, query?: string): Promise<SessionIndexEntryWithApproval[]> {
  const entries = query ? await searchSessions(sessionsDir, query, email) : await listSessions(sessionsDir, email);
  return withPendingApprovalEntries(registry, entries, email, query || undefined);
}

/** Mirrors the provider construction in cli.ts's --base-url branch. `signal` only matters for the embedded provider — it's the model download's cancellation handle; the other two providers make no download, so they simply ignore it. */
export function buildProvider(
  config: ProviderConfig,
  onDownloadProgress?: (status: ModelDownloadProgress) => void,
  signal?: AbortSignal
): ModelProvider {
  if (config.kind === "openai-compatible") {
    return new OpenAICompatibleProvider({ baseUrl: config.baseUrl, local: true });
  }
  if (config.kind === "anthropic") {
    return new AnthropicProvider({ apiKey: config.apiKey, model: config.model });
  }
  if (config.kind === "openai") {
    return new OpenAIProvider({ apiKey: config.apiKey ?? "", model: config.model });
  }
  if (config.kind === "gemini") {
    return new GeminiProvider({ apiKey: config.apiKey ?? "", model: config.model });
  }
  if (config.kind === "freellmapi") {
    // Always provided by main.ts's resolvedConfig ternary before a real
    // session starts — this only fires if some other future caller (a
    // test, a hypothetical CLI path) constructs this config directly
    // without going through that resolution step. Silently falling back
    // to "" the way apiKey does for openai/gemini would be actively
    // wrong here: it'd point the vendored server at a nonsensical DB
    // path instead of just running with no key configured.
    if (!config.userDataDir) {
      throw new Error("freellmapi provider config is missing userDataDir — main.ts must resolve it before starting a session.");
    }
    return new FreellmapiProxyProvider({ userDataDir: config.userDataDir });
  }
  if (!isEmbeddedModelId(config.size) && !config.size.startsWith("hf:")) {
    throw new Error(`Invalid embedded model size: ${config.size}`);
  }
  return new EmbeddedLlamaProvider({ size: config.size, onDownloadProgress, signal });
}

/**
 * The cloud providers a session may fall back to when its own provider hits a rate limit or runs out,
 * and the plain-words name of the primary provider for messages. A cloud provider falls back to the other
 * configured cloud providers. The free-tier router is never itself a fallback target, but it does fall
 * back to whichever cloud provider the person configured.
 */
async function resolveFallbacks(
  config: SessionConfig,
  deps: { providerFactory?: (c: ProviderConfig) => ModelProvider; settingsDir?: string; storageCrypto?: StorageCrypto }
): Promise<{ fallbackProviders: { provider: ModelProvider; model: string; label: string }[] | undefined; providerLabel: string | undefined }> {
  const CLOUD_KINDS: CloudProviderKind[] = ["anthropic", "openai", "gemini"];
  const isCloudPrimary = (CLOUD_KINDS as string[]).includes(config.provider.kind);
  // freellmapi is never itself a CloudProviderKind (no per-provider
  // settings file, never a valid fallback TARGET — cloud providers don't
  // fall back to it), but the spec requires the opposite direction: when
  // the free-tier router comes back exhausted, fall back to whatever cloud
  // provider the user has configured. excludeKind: undefined here means
  // "every configured cloud provider is a candidate", not "exclude none of
  // three minus itself" — freellmapi isn't in that set to begin with.
  const isFreellmapiPrimary = config.provider.kind === "freellmapi";
  let fallbackProviders: { provider: ModelProvider; model: string; label: string }[] | undefined;
  if (deps.settingsDir && (isCloudPrimary || isFreellmapiPrimary)) {
    const candidates = await resolveFallbackOrder(
      deps.settingsDir,
      deps.storageCrypto,
      isCloudPrimary ? (config.provider.kind as CloudProviderKind) : undefined
    );
    // Goes through the same providerFactory injection point the primary
    // provider does (not a bare buildProvider() call) — a fallback
    // candidate is still a provider a caller/test may need to substitute,
    // and building it any other way would make fallback behavior
    // impossible to exercise without a real network call.
    fallbackProviders = candidates.map((c) => ({
      provider: (deps.providerFactory ?? buildProvider)({ kind: c.kind, apiKey: c.apiKey, model: c.model } as ProviderConfig),
      model: c.model,
      label: CLOUD_LABEL_BY_KIND[c.kind],
    }));
  }
  const providerLabel = isCloudPrimary
    ? CLOUD_LABEL_BY_KIND[config.provider.kind as CloudProviderKind]
    : isFreellmapiPrimary
      ? "The free-tier router"
      : undefined;
  return { fallbackProviders, providerLabel };
}

/** The model id a session asks its provider for. */
function modelIdFor(provider: ProviderConfig): string {
  return provider.kind === "openai-compatible"
    ? provider.model
    : provider.kind === "anthropic" || provider.kind === "openai" || provider.kind === "gemini"
      ? (provider.model ?? DEFAULT_MODEL_BY_CLOUD_KIND[provider.kind])
      : provider.kind === "freellmapi"
        ? "auto"
        : provider.size;
}

export async function startSession(
  registry: SessionRegistry,
  config: SessionConfig,
  deps: {
    providerFactory?: (c: ProviderConfig, onDownloadProgress?: (status: ModelDownloadProgress) => void, signal?: AbortSignal) => ModelProvider;
    onDownloadProgress?: (status: ModelDownloadProgress) => void;
    /** Lets the caller cancel an in-progress embedded-model download — see buildProvider. */
    signal?: AbortSignal;
    resume?: ResumePayload;
    /** Live getter for currently-connected MCP servers' tools (plus the
     * GitHub tools), supplied by main.ts — see mcpClient.ts/mcpToolAdapter.ts.
     * A function, not a snapshot array (correctness audit finding, MCP
     * Medium): ToolRegistry re-calls this on every lookup rather than
     * caching its result once, so an MCP server disconnected or removed
     * after this session starts stops being callable on the very next
     * turn instead of staying stale for the session's whole life. Defaults
     * to none, so every existing caller/test is unaffected. */
    getExtraTools?: () => Tool[];
    /** Directory holding anthropic-settings.json/openai-settings.json/gemini-settings.json — passed so startSession can resolve fallback candidates via providerFallback.ts. Undefined (every existing caller/test that doesn't care about fallback) means no fallback is ever configured, exactly like today's behavior. */
    settingsDir?: string;
    storageCrypto?: StorageCrypto;
    getGithubToken?: () => Promise<string | null>;
  } = {}
): Promise<{ sessionId: string; workspaceRoot: string; checkpointHash: string | null }> {
  const provider = (deps.providerFactory ?? buildProvider)(config.provider, deps.onDownloadProgress, deps.signal);
  const health = await provider.healthCheck();
  if (!health.ok) {
    // Plain words for the user: the provider's internal id ("embedded-llama") says nothing to them.
    throw new Error(`Could not start the model. ${health.error}`);
  }

  const sessionId = deps.resume?.sessionId ?? crypto.randomUUID();
  const pendingApprovals = new Map<string, (response: PermissionResponse) => void>();
  const pendingPlanApproval: { resolve: ((approved: boolean) => void) | null } = { resolve: null };
  const hasWorkspace = config.workspaceRoot !== undefined;
  const extraFolders = { list: [] as string[] };
  const workspaceRoot = config.workspaceRoot ?? os.homedir();
  if (registry.extraFoldersFile && hasWorkspace) extraFolders.list = await listExtraFolders(registry.extraFoldersFile, workspaceRoot).catch(() => []);

  // Starting a session under an id that's already live (a resume of a
  // session whose previous in-memory entry was never cleaned up) must not
  // leak the old entry's model — tear it down first.
  const existing = registry.sessions.get(sessionId);
  if (existing) {
    await finalizeEntry(registry, existing);
  }

  const { fallbackProviders, providerLabel } = await resolveFallbacks(config, deps);

  const session = new AgentSession({
    workspaceRoot,
    hasWorkspace,
    model: modelIdFor(config.provider),
    provider,
    // The small embedded models misuse extra planning tools; every other provider gets the task list and the helper.
    tools: defaultToolRegistry(deps.getExtraTools ?? (() => []), { extraFolders: registry.extraFoldersFile && hasWorkspace ? () => extraFolders.list : undefined, background: config.provider.kind !== "embedded", taskList: config.provider.kind !== "embedded", delegate: config.provider.kind !== "embedded", webSearch: config.provider.kind !== "embedded", memory: registry.memoryDir !== undefined && config.provider.kind !== "embedded", codeSearch: config.provider.kind !== "embedded" }),
    memoryDir: registry.memoryDir,
    agentsDir: registry.agentsDir,
    memoryNotes: registry.memoryDir ? formatMemoryForPrompt(await loadMemory(registry.memoryDir, hasWorkspace ? workspaceRoot : null)) : undefined,
    getGithubToken: deps.getGithubToken,
    permissionMode: config.mode,
    initialMessages: deps.resume?.initialMessages,
    // No rules for the home-directory fallback: that is not a workspace the user chose.
    allowedCommands: registry.commandRulesFilePath && hasWorkspace ? await listAllowedCommands(registry.commandRulesFilePath, workspaceRoot) : [],
    onCommandRemembered: async (command) => {
      if (registry.commandRulesFilePath) await addAllowedCommand(registry.commandRulesFilePath, session.getWorkspaceRoot(), command);
    },
    getHooks: () => loadHooks(registry.hooksFilePath),
    onUnpromptedWrite: async () => {
      if (!registry.commandRulesFilePath) return;
      await clearAllowedCommands(registry.commandRulesFilePath, session.getWorkspaceRoot());
      await reloadCommandRules(registry);
    },
    onApprovalNeeded: (call) =>
      new Promise<PermissionResponse>((resolve) => {
        pendingApprovals.set(call.id, resolve);
        registry.onPendingApprovalsChanged?.();
      }),
    planFirst: config.planFirst,
    onPlanApprovalNeeded: () =>
      new Promise<boolean>((resolve) => {
        pendingPlanApproval.resolve = resolve;
        registry.onPendingApprovalsChanged?.();
      }),
    fallbackProviders,
    providerLabel,
    // Final-review finding C3: only restore the checkpoint when it was
    // actually made in THIS workspace — a resumed session or a
    // provider-change mid-session restart can land in a workspace the
    // old checkpoint hash doesn't belong to at all (SessionRecord never
    // used to persist workspaceRoot, so a resume just runs in whatever
    // the tab currently shows). Usually a mismatched hash just makes a
    // later `git checkout` fail, but git worktrees of the same repo share
    // one object database — there it can resolve successfully in the
    // WRONG worktree and overwrite its files. A legacy record (no
    // checkpointWorkspaceRoot recorded at all) is treated as "unknown",
    // which never matches, same safe default as discarding the checkpoint.
    initialCheckpointHash: deps.resume && deps.resume.checkpointWorkspaceRoot === workspaceRoot ? deps.resume.checkpointHash : null,
  });

  // Fixed once here: a resumed session keeps its original owner regardless
  // of who's signed in right now; a brand-new session is stamped with
  // whoever's signed in at the moment it's created, once, not re-derived
  // on every later save (see the field's own doc comment).
  const ownerEmail = deps.resume ? deps.resume.ownerEmail : registry.cloudSync ? await registry.cloudSync.getOwnerEmail() : null;

  registry.sessions.set(sessionId, {
    session,
    provider,
    pendingApprovals,
    pendingPlanApproval,
    extraFolders,
    events: deps.resume ? [...deps.resume.priorEvents] : [],
    title: deps.resume?.title ?? null,
    createdAt: deps.resume?.createdAt ?? Date.now(),
    deleted: false,
    inFlightOperation: null,
    ownerEmail,
    providerConfig: toPersistedProviderConfig(config.provider),
  });
  // Final-review finding I3: lets the renderer show "Revert this task"
  // immediately on a successful resume with a real, workspace-matching
  // checkpoint, instead of only after a later tab-switch happens to
  // replay a stale checkpoint.created event from the old task's history
  // (beginSession's own "fresh session" code otherwise unconditionally
  // hides the button, assuming there's nothing to revert yet).
  return { sessionId, workspaceRoot, checkpointHash: session.getCheckpointHash() };
}

/**
 * Updates an active session's workspace and/or permission mode in place —
 * deliberately the ONLY way to change a live session's settings without
 * tearing down and rebuilding its provider. Editing the provider/model
 * itself must go through cancelSession + startSession(resume) instead,
 * and the embedded provider specifically must never do that while another
 * one is live: node-llama-cpp's native addon crashed the whole process
 * (an uncaught C++ exception, not a JS error catch could stop) when a
 * second model load started shortly after the first's disposal — a real
 * finding from live testing, not a hypothetical. This function exists so
 * the overwhelmingly common edit (workspace or mode, not model) never has
 * to risk that path at all.
 */
export function updateLiveSessionSettings(
  registry: SessionRegistry,
  sessionId: string,
  updates: { workspaceRoot?: string; mode?: PermissionMode; planFirst?: boolean }
): boolean {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return false;
  // Reaching this from the renderer's "Edit settings…" flow always means
  // the user explicitly picked a folder — hasWorkspace is true here even
  // though setWorkspaceRoot defaults to true anyway, to make that explicit
  // at the one call site that can flip a session from no-workspace into a
  // real one.
  if (updates.workspaceRoot !== undefined) {
    entry.session.setWorkspaceRoot(updates.workspaceRoot, true);
    // The new workspace has its own extra folders. Until they load, none apply.
    entry.extraFolders.list = [];
    void reloadExtraFolders(registry, entry).catch(() => {});
    // The new workspace has its own always-allowed commands.
    void reloadCommandRules(registry).catch(() => {});
    // And its own project notes.
    if (registry.memoryDir) {
      const memoryDir = registry.memoryDir;
      void loadMemory(memoryDir, updates.workspaceRoot).then((m) => entry.session.setMemoryNotes(formatMemoryForPrompt(m))).catch(() => {});
    }
  }
  if (updates.mode !== undefined) entry.session.setPermissionMode(updates.mode);
  if (updates.planFirst !== undefined) entry.session.setPlanFirst(updates.planFirst);
  return true;
}

export interface LiveSessionSnapshot {
  messages: ChatMessage[];
  events: AgentEvent[];
  title: string;
  createdAt: number;
  ownerEmail: string | null;
  /** The workspace this session is actually running against right now — read live off the session (reflects a mid-session setWorkspaceRoot via Edit settings…), not merely whatever it started with. A tab reattaching to a still-live session (see resumeSession in renderer.ts) has no other way to show the right workspace text. */
  workspaceRoot: string;
}

/**
 * The live, in-memory state of an active session — same shape persistSession
 * writes to disk, but read directly from the registry entry instead. A
 * session is only ever saved to disk once its first task completes
 * (persistSession runs from doRunTask, not from startSession), so a caller
 * that needs "whatever this session currently is" — e.g. applying edited
 * settings mid-conversation — can't rely on loadSessionRecord() returning
 * anything for a session that hasn't run a task yet. This works regardless.
 */
/**
 * Security audit finding (confirmed, medium): session-ipc-missing-owner-
 * authorization. agent:list-sessions/agent:search-sessions filter by the
 * signed-in account's ownerEmail, but every other session-mutating/
 * controlling IPC handler (load-session, get-live-session,
 * update-session-settings, delete-session, respond-permission,
 * respond-plan, cancel-session, get-checkpoint, revert-checkpoint,
 * get-changes, run-task) took a bare session id with no ownership check
 * at all — any caller holding a foreign session id could load/run/
 * modify/delete it. A concrete reachability path: account A starts a
 * task, signs out mid-task, account B signs in within the same running
 * window — A's task keeps running in the registry, and a generic,
 * non-account-scoped agent:event listener could leak A's real session id
 * to the now-B-signed-in renderer, which could then feed it to any of
 * these unguarded handlers.
 *
 * This is the single shared authorization check main.ts's IPC handlers
 * use before acting on a caller-supplied session id — checked at the
 * actual IPC trust boundary (main.ts), not pushed down into this
 * module's own session-mutating functions, so none of their existing
 * signatures (or their many existing callers/tests) need to change.
 * Checks the LIVE registry entry first (an active session not yet
 * persisted to disk has no on-disk record to read at all), falling back
 * to the on-disk record for a session the live registry has forgotten
 * (e.g. after an app restart). Returns undefined — distinct from a real
 * `null` owner — when the session exists nowhere at all, so a caller can
 * tell "doesn't exist" apart from "exists, but isn't yours" without an
 * extra lookup.
 */
export async function getSessionOwnerEmail(registry: SessionRegistry, sessionId: string): Promise<string | null | undefined> {
  const live = registry.sessions.get(sessionId);
  if (live) return live.ownerEmail;
  const record = await loadSessionRecord(registry.sessionsDir, sessionId);
  return record ? record.ownerEmail : undefined;
}

/**
 * The actual authorization decision behind main.ts's
 * isSessionOwnedByCurrentAccount: given the currently signed-in account's
 * email and a session's real owner (from getSessionOwnerEmail above),
 * is this caller allowed to act on this session? Pulled out as a pure
 * function — no registry, no disk, no auth-file decryption — specifically
 * so this security-critical boundary has direct test coverage. main.ts's
 * own wrapper (which performs the two async lookups) is exercised only
 * indirectly, since it requires a running Electron process to test; this
 * is where a bug (e.g. an inverted comparison or a dropped undefined
 * check) would actually hide.
 *
 * ownerEmail === undefined means the session exists nowhere at all
 * (never persisted, no live entry) — allowed through unchanged so the
 * caller's own "not found" handling still applies, and a denial stays
 * indistinguishable from "doesn't exist" (see getSessionOwnerEmail's own
 * doc comment). Any other ownerEmail (including a real null, which can
 * occur for a legacy session type without a per-account model) must
 * match the caller's email exactly.
 */
export function isOwnerMatch(callerEmail: string | null, ownerEmail: string | null | undefined): boolean {
  if (ownerEmail === undefined) return true;
  return ownerEmail === callerEmail;
}

export function getLiveSessionSnapshot(registry: SessionRegistry, sessionId: string): LiveSessionSnapshot | null {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return null;
  return {
    messages: entry.session.getMessages(),
    events: entry.events,
    title: entry.title ?? "(untitled)",
    createdAt: entry.createdAt,
    ownerEmail: entry.ownerEmail,
    workspaceRoot: entry.session.getWorkspaceRoot(),
  };
}

/** Whether the session currently has a checkpoint to revert to — used by the renderer to decide whether to show "Revert this task" at all. */
export function getCheckpointHash(registry: SessionRegistry, sessionId: string): string | null {
  return registry.sessions.get(sessionId)?.session.getCheckpointHash() ?? null;
}

/**
 * Reverts the session's workspace to its current checkpoint (see
 * AgentSession.getCheckpointHash — one per task, the most recent task that
 * actually wrote/executed something). Refuses while a task is actively
 * running: reverting mid-write risks either the in-flight write completing
 * AFTER the revert (silently undoing it) or corrupting a file the revert
 * and the write touch at the same instant — neither is a checkpoint bug to
 * paper over, it's a real race to refuse outright instead.
 */
export async function revertSessionCheckpoint(registry: SessionRegistry, sessionId: string): Promise<{ ok: boolean; error?: string }> {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return { ok: false, error: "Unknown session." };
  if (entry.inFlightOperation?.kind === "task") return { ok: false, error: "Can't revert while a task is running." };
  if (entry.inFlightOperation?.kind === "revert") return { ok: false, error: "A revert is already in progress for this session." };
  const hash = entry.session.getCheckpointHash();
  if (!hash) return { ok: false, error: "No checkpoint available for this session." };
  // Correctness audit finding (session Medium #2): the entry.inFlightOperation
  // check just above was the ONLY guard against a task starting mid-revert
  // — checked once, synchronously, then several awaited git subprocess
  // calls ran with no lock held across that window, leaving a real
  // check-then-act race (a runTask call issued during that window
  // started a real task concurrently with the revert's own checkout).
  // Claiming the SAME entry.inFlightOperation lock revertSessionCheckpoint
  // already reads from — synchronously, before the first await below —
  // closes it symmetrically: runTask now refuses while this is set,
  // exactly like this function already refuses while a task is running.
  const revertPromise = (async () => {
    // Correctness audit finding (session Medium #3): a checkpoint is a
    // deliberately dangling, unreferenced git commit (see checkpoints.ts's
    // own doc comment — "eventually GC'd"), so revertToCheckpoint can
    // genuinely fail for reasons outside this function's control (the
    // commit got pruned, a git subprocess error) — same shape of failure
    // getSessionChanges below already guards against. Without this, that
    // failure propagated as an unhandled rejection instead of the clear
    // {ok:false, error} this function's own return type promises.
    await revertToCheckpoint(entry.session.getWorkspaceRoot(), hash);
  })();
  const lock = { kind: "revert" as const, promise: revertPromise };
  entry.inFlightOperation = lock;
  try {
    await revertPromise;
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (entry.inFlightOperation === lock) entry.inFlightOperation = null;
  }
}

/**
 * Every file changed since the session's current checkpoint, each with its
 * full diff attached — read-only, so unlike revertSessionCheckpoint this is
 * safe to call even while a task is actively running (it's just a snapshot
 * of that instant, not a mutation racing the task's own writes).
 */
export async function getSessionChanges(
  registry: SessionRegistry,
  sessionId: string
): Promise<{ ok: true; changes: FileChangeWithDiff[] } | { ok: false; error: string }> {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return { ok: false, error: "Unknown session." };
  const hash = entry.session.getCheckpointHash();
  if (!hash) return { ok: false, error: "No checkpoint available for this session." };
  try {
    const changes = await getChanges(entry.session.getWorkspaceRoot(), hash);
    return { ok: true, changes };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function persistSession(registry: SessionRegistry, sessionId: string, entry: SessionEntry): Promise<void> {
  if (entry.deleted) return;
  // lastSyncCheckpoint is cloud sync's own bookkeeping about ITS last
  // successful push/pull (see SessionRecord's doc comment) — a normal
  // task-completion save has nothing to do with that and must carry it
  // forward unchanged, not silently reset it to null every time a task
  // finishes (which would force every single reconcile pass back onto the
  // less-robust updatedAt-fallback comparison).
  const existing = await loadSessionRecord(registry.sessionsDir, sessionId);
  const checkpointHash = entry.session.getCheckpointHash();
  const record: SessionRecord = {
    id: sessionId,
    title: entry.title ?? "(untitled)",
    messages: entry.session.getMessages(),
    events: entry.events,
    createdAt: entry.createdAt,
    updatedAt: Date.now(),
    ownerEmail: entry.ownerEmail,
    // Correctness audit finding (session High #1, #2): provider/model are
    // fixed for the entry's lifetime (see providerConfig's own doc
    // comment); mode/planFirst/checkpointHash are read LIVE off the
    // session so a mid-session "Edit settings…" change or a later
    // checkpoint is never persisted stale.
    provider: entry.providerConfig,
    mode: entry.session.getPermissionMode(),
    planFirst: entry.session.getPlanFirst(),
    checkpointHash,
    // Final-review finding C3: paired with checkpointHash so a later
    // resume/restart can refuse to restore it into a different workspace
    // — see SessionRecord's own doc comment. getWorkspaceRoot() is the
    // SAME live value setWorkspaceRoot keeps in lock-step with the
    // checkpoint (it clears the hash on any real change), so this is
    // never stale relative to checkpointHash above.
    checkpointWorkspaceRoot: checkpointHash ? entry.session.getWorkspaceRoot() : null,
    lastSyncCheckpoint: existing?.lastSyncCheckpoint ?? null,
  };
  await saveSession(registry.sessionsDir, record);
  // Fire-and-forget: syncUploadToCloud never rejects (it catches everything
  // internally), and this function is awaited inside doRunTask, which
  // entry.inFlightOperation tracks — finalizeEntry awaits
  // entry.inFlightOperation before disposing the model provider's native
  // resources, so an awaited slow/hung cloud sync call here would directly
  // delay freeing the model's memory on cancel/delete/resume-over-existing.
  void syncUploadToCloud(registry, record);
}

/** Best-effort: cloud sync must never fail or delay the caller. A missing drive.appdata scope (DriveScopeError) is reported once via onScopeError; any other failure (offline, revoked token, transient Drive error) is swallowed (never thrown to the caller) and simply retried on the next save — but logged, so a persistently broken backup is diagnosable instead of silently invisible. */
async function syncUploadToCloud(registry: SessionRegistry, record: SessionRecord): Promise<void> {
  if (!registry.cloudSync) return;
  const { getAccessToken, onScopeError, uploadSession: upload = driveUploadSession } = registry.cloudSync;
  try {
    const token = await getAccessToken();
    if (!token) return;
    const { modifiedTime } = await upload(token, record);
    // Correctness audit finding (session Medium #1): without this, every
    // continuous per-task upload (this function) would leave the local
    // checkpoint stale relative to what Drive now actually holds — the
    // NEXT reconcileSessions pass would then see "remote changed" (it did,
    // but only because THIS device just pushed it) and misread its own
    // background upload as a concurrent edit from another device,
    // routing every subsequent save into the conflict-preservation branch
    // for no reason. Refreshing the checkpoint here keeps it accurate
    // between reconcile passes, exactly like reconcileSessions' own push
    // branch does after a push it drives itself.
    //
    // Final-review finding C1: `record` is a snapshot captured when THIS
    // upload started — by the time it finishes (the upload itself is a
    // real network round-trip), a second task can have completed and
    // saved a newer record, or the session can have been deleted outright
    // (removeSession's own file delete doesn't wait for an in-flight
    // upload like this one to finish). Writing `record` back unconditionally
    // would silently roll back that newer save, or resurrect a deleted
    // session's file. Re-reading the CURRENT on-disk state right before
    // this write and only proceeding when nothing has changed since (same
    // updatedAt, still exists) makes this a pure no-op in both of those
    // cases instead of an old-copy overwrite — the next save's own upload
    // will seed a correct, up-to-date checkpoint regardless.
    const current = await loadSessionRecord(registry.sessionsDir, record.id);
    if (current && current.updatedAt === record.updatedAt) {
      await saveSession(registry.sessionsDir, { ...current, lastSyncCheckpoint: { remoteModifiedTime: modifiedTime, localUpdatedAt: record.updatedAt } });
    }
  } catch (err) {
    if (err instanceof DriveScopeError) onScopeError();
    else console.warn(`[cloudSync] upload failed for session ${record.id}, will retry on next save:`, err);
  }
}

/**
 * Mirrors syncUploadToCloud's best-effort contract for the delete path —
 * with one difference upload doesn't need: a failed/un-attemptable delete
 * must not be allowed to just vanish. The local record is already gone by
 * the time this runs (removeSession's own deleteSession call happens
 * first), so if the Drive-side tombstone never gets pushed, the NEXT
 * reconcile sees a remote file with no local copy and resurrects it —
 * silently undoing a delete the user already made. addPendingDelete
 * durably records that this id still needs its tombstone pushed;
 * reconcileSessions flushes the list (retrying this exact push) before it
 * does anything else, including on the very first reconcile after a fresh
 * sign-in — the case this was originally filed against (deleting while
 * signed out).
 */
async function syncDeleteFromCloud(registry: SessionRegistry, sessionId: string): Promise<void> {
  if (!registry.cloudSync) return;
  const { getAccessToken, onScopeError, deleteRemoteSession: del = driveDeleteRemoteSession } = registry.cloudSync;
  try {
    const token = await getAccessToken();
    if (!token) {
      await addPendingDelete(registry.sessionsDir, sessionId);
      return;
    }
    await del(token, sessionId);
    await removePendingDelete(registry.sessionsDir, sessionId);
  } catch (err) {
    if (err instanceof DriveScopeError) onScopeError();
    else console.warn(`[cloudSync] remote delete failed for session ${sessionId}, will retry on next reconcile:`, err);
    await addPendingDelete(registry.sessionsDir, sessionId);
  }
}

async function* commandMessage(text: string): AsyncGenerator<AgentEvent> {
  yield { type: "text", text };
  yield { type: "done", success: true, summary: "Command answered." };
}

/** Tells the user that what they typed was replaced by a command's text before the model saw it. */
async function* withExpansionNote(command: string | undefined, events: AsyncIterable<AgentEvent>): AsyncGenerator<AgentEvent> {
  if (command) yield { type: "status", message: `Running your /${command} command.` };
  yield* events;
}

/** Runs a task that must not change files (/review): the session is in PLAN mode for the run, then goes back to the mode it had. A model that ignores "do not change any file" is stopped by the mode. */
async function* runReadOnly(session: AgentSession, task: string, attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }): AsyncGenerator<AgentEvent> {
  const previous = session.getPermissionMode();
  session.setPermissionMode("PLAN");
  try {
    yield* session.run(task, attachments);
  } finally {
    session.setPermissionMode(previous);
  }
}

/**
 * /commit: the model only writes the message, in one plain request with no tools (any model can answer that; a small one
 * in the full agent loop answers a diff with an edit or a refusal). The app cleans the message and runs git add and git commit
 * itself, through the normal approval prompt.
 */
async function* commitByApp(session: AgentSession, commit: { files: string[]; messageRequest: { system: string; user: string } }): AsyncGenerator<AgentEvent> {
  yield { type: "status", message: "Writing the commit message…" };
  const reply = await session.askOnce(commit.messageRequest.system, commit.messageRequest.user);
  let lines = reply ? sanitizeCommitMessage(reply) : null;
  if (!lines) {
    // A plain message that names the files is better than none; the command is shown for your approval.
    lines = fallbackCommitMessage(commit.files);
    yield { type: "status", message: "The model did not write a usable commit message, so a plain one is used. You see it in the command before you approve it." };
  }
  yield { type: "status", message: `Commit message: ${lines[0]}` };
  const [add, commitCmd] = commitCommands(commit.files, lines);
  for (const command of [add, commitCmd]) {
    let succeeded = false;
    for await (const event of session.runCommandForApp(command)) {
      if (event.type === "tool.result") succeeded = event.result.ok;
      yield event;
    }
    if (!succeeded) {
      yield { type: "done", success: false, summary: "No commit was made: a git command did not finish (it was refused or failed)." };
      return;
    }
  }
  yield { type: "done", success: true, summary: `Committed: ${lines[0]}` };
}

async function doRunTask(
  registry: SessionRegistry,
  sessionId: string,
  entry: SessionEntry,
  task: string,
  onEvent: (event: AgentEvent) => void,
  attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }
): Promise<void> {
  if (entry.title === null) {
    entry.title = task.length > 60 ? `${task.slice(0, 60)}…` : task;
  }

  try {
    // Persisting on "done" alone (not "error") is deliberate, not a gap:
    // every exit path in agent.ts's run() — success, turn-budget exceeded,
    // or a provider error — always yields "done" as its final event, with
    // "error" (when present) yielded immediately before it. Persisting on
    // both would just save the same final state twice.
    // A task that starts with "/name" is a command: it is handled here
    // and only an expanded custom command ever reaches the model.
    const resolved = await resolveSlashCommand(task, registry.commandsDir, registry.memoryDir ? { dir: registry.memoryDir, workspaceRoot: entry.session.hasChosenWorkspace() ? entry.session.getWorkspaceRoot() : null } : undefined, entry.session.hasChosenWorkspace() ? entry.session.getWorkspaceRoot() : null, registry.extraFoldersFile);
    if (resolved.kind === "message") await reloadExtraFolders(registry, entry);
    const events: AsyncIterable<AgentEvent> =
      resolved.kind === "compact"
        ? entry.session.compactNow()
        : resolved.kind === "message"
          ? commandMessage(resolved.text)
          : withExpansionNote(
              resolved.command,
              resolved.command === "review"
                ? runReadOnly(entry.session, resolved.task, attachments)
                : resolved.command === "commit" && resolved.commit
                  ? commitByApp(entry.session, resolved.commit)
                  : entry.session.run(resolved.task, attachments)
            );
    for await (const event of events) {
      if (!isEphemeralStreamEvent(event)) entry.events.push(event);
      onEvent(event);
      if (event.type === "done") {
        await persistSession(registry, sessionId, entry).catch(() => {});
      }
    }
  } catch (err: any) {
    const errorEvent: AgentEvent = { type: "error", message: `Unexpected session error: ${err.message}` };
    const doneEvent: AgentEvent = { type: "done", success: false, summary: "Unexpected error." };
    entry.events.push(errorEvent, doneEvent);
    onEvent(errorEvent);
    onEvent(doneEvent);
    await persistSession(registry, sessionId, entry).catch(() => {});
  }
}

export async function runTask(
  registry: SessionRegistry,
  sessionId: string,
  task: string,
  onEvent: (event: AgentEvent) => void,
  attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }
): Promise<void> {
  const entry = registry.sessions.get(sessionId);
  if (!entry) throw new Error(`Unknown session: ${sessionId}`);
  // Correctness audit finding (session Medium #2): the OPPOSITE direction
  // of revertSessionCheckpoint's own "can't revert while a task is
  // running" guard — entry.inFlightOperation is now the single shared lock
  // between a running task AND a mid-flight revert (see that function), so
  // a runTask call during either refuses the same way, rather than racing
  // a live agent write against the revert's own checkout+cleanup.
  if (entry.inFlightOperation) throw new Error("A task or revert is already in progress for this session.");

  const runPromise = doRunTask(registry, sessionId, entry, task, onEvent, attachments);
  const lock = { kind: "task" as const, promise: runPromise };
  entry.inFlightOperation = lock;
  try {
    await runPromise;
  } finally {
    if (entry.inFlightOperation === lock) entry.inFlightOperation = null;
  }
}

/** No-op on an unknown session/callId — the renderer may race a stale click against a session that already moved on. approvedHunkIds is only ever meaningful for a real edit_file partial approval; every other caller simply omits it. */
export function respondPermission(registry: SessionRegistry, sessionId: string, callId: string, approved: boolean, approvedHunkIds?: number[], remember?: boolean): void {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return;
  const resolve = entry.pendingApprovals.get(callId);
  if (!resolve) return;
  entry.pendingApprovals.delete(callId);
  registry.onPendingApprovalsChanged?.();
  resolve({ approved, approvedHunkIds, remember: remember === true });
}

/** Same contract as respondPermission, for the single pending plan approval (see SessionEntry.pendingPlanApproval) — no callId, since at most one plan is ever pending per session. */
export function respondPlan(registry: SessionRegistry, sessionId: string, approved: boolean): void {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return;
  const resolve = entry.pendingPlanApproval.resolve;
  if (!resolve) return;
  entry.pendingPlanApproval.resolve = null;
  registry.onPendingApprovalsChanged?.();
  resolve(approved);
}

/**
 * Shared teardown for a live entry: resolves any pending permission prompt
 * with `false` (so a run awaiting approval can't hang forever once its
 * session is being cancelled or deleted out from under it), cooperatively
 * cancels the agent loop, waits for whatever task is currently in flight to
 * actually finish (so the model's native resources are never freed mid
 * generation), then disposes the provider's local resources.
 */
async function finalizeEntry(registry: SessionRegistry, entry: SessionEntry): Promise<void> {
  const hadPending = entry.pendingApprovals.size > 0 || entry.pendingPlanApproval.resolve !== null;
  for (const resolve of entry.pendingApprovals.values()) resolve({ approved: false });
  entry.pendingApprovals.clear();
  if (entry.pendingPlanApproval.resolve) {
    entry.pendingPlanApproval.resolve(false);
    entry.pendingPlanApproval.resolve = null;
  }
  if (hadPending) registry.onPendingApprovalsChanged?.();
  entry.session.cancel();
  await entry.inFlightOperation?.promise.catch(() => {});
  await entry.provider.dispose?.().catch(() => {});
}

/**
 * Cooperative: agent.ts checks the cancelled flag at loop boundaries, not
 * mid-await. Frees the session's model resources once any in-flight task
 * actually stops, and removes the entry from the registry — a cancelled
 * session is no longer live, so nothing should keep finding it here.
 *
 * That removal matters beyond tidiness: startSession's own "an entry
 * already exists under this id" cleanup path exists for a session whose
 * previous in-memory entry was never cleaned up (e.g. a stale entry
 * surviving an app reload). It was never meant to handle "this same,
 * already-cancelled entry, seconds ago, in the same running process" — but
 * that's exactly what happens when a caller cancels a session and then
 * immediately calls startSession again with the same id to resume it
 * (editing an active session's settings; also latent in the sidebar's
 * resume flow if a user re-clicks the session that's already active).
 * Without this removal, that second startSession call redundantly
 * re-finalizes (and, for an embedded provider, re-disposes) the same
 * already-torn-down entry while the new provider is concurrently loading a
 * fresh copy of the model — real resource contention, not a deadlock, but
 * severe enough to look like one.
 */
/**
 * Stops only the task currently running in this session — a much lighter
 * touch than cancelSession: no pending approvals are rejected, the
 * provider isn't disposed, and the entry stays in the registry. The
 * in-flight runTask() call unwinds on its own (AgentSession.stopCurrentTask
 * aborts the provider call and winds the turn loop down to its normal
 * "done" event), and runTask's own `finally` clears entry.inFlightOperation
 * exactly as it would for a task that finished normally — so a new
 * runTask() call on this session works immediately afterward, no
 * different from the session having just finished a task on its own.
 * No-op if nothing is running (a stale click after the task already
 * finished, or a session that was never asked to run anything) — and,
 * now that the lock's `kind` is explicit (see SessionEntry's own doc
 * comment), also a no-op if what's actually in flight is a revert:
 * AgentSession has no task to stop in that case, and calling
 * stopCurrentTask anyway would be a silent, misleading no-op dressed up
 * as "stopping" something that was never running.
 */
export function stopTask(registry: SessionRegistry, sessionId: string): void {
  const entry = registry.sessions.get(sessionId);
  if (entry?.inFlightOperation?.kind !== "task") return;
  entry.session.stopCurrentTask();
}

export async function cancelSession(registry: SessionRegistry, sessionId: string): Promise<void> {
  const entry = registry.sessions.get(sessionId);
  if (!entry) return;
  await finalizeEntry(registry, entry);
  // Only remove if this is still the same entry — in principle a caller
  // could already have started a new session under this id while this
  // cancel's async teardown was in flight; that newer entry must survive.
  if (registry.sessions.get(sessionId) === entry) {
    registry.sessions.delete(sessionId);
  }
}

/**
 * Deletes the persisted record and, if the session is currently live, tears
 * it down first (see finalizeEntry) and marks it deleted so an in-flight
 * task's terminal event can't resurrect the record by saving right after
 * this delete completes.
 */
export async function removeSession(registry: SessionRegistry, sessionId: string): Promise<void> {
  const entry = registry.sessions.get(sessionId);
  if (entry) {
    entry.deleted = true;
    await finalizeEntry(registry, entry);
  }
  await deleteSession(registry.sessionsDir, sessionId);
  registry.sessions.delete(sessionId);
  // Fire-and-forget for the same reason as persistSession's upload call —
  // syncDeleteFromCloud never rejects, and callers no longer need to wait on
  // it for correctness.
  void syncDeleteFromCloud(registry, sessionId);
}
