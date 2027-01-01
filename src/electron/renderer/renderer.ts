import type { AgentEvent, AttachedImage, AttachedText, ChatMessage, PermissionMode, ProposedPlan, ToolCall } from "../../types.js";
import { createMentionPicker } from "./mentionPicker.js";
import { isEphemeralStreamEvent } from "../../types.js";
import { groupDiffIntoSegments } from "../../diffUtil.js";
import type { ProviderConfig, SessionConfig } from "../sessionRegistry.js";
import type { FileChangeWithDiff } from "../../changesSince.js";
import type { PickedAttachment } from "../attachments.js";
import {
  createTabRegistry,
  openNewTab,
  closeTab,
  focusTab,
  findTabForSession,
  tabDotState,
  activeTab,
  routeEvent,
  resetTabToUnconfigured,
  defaultTabConfig,
  lastEventStillRunning,
  filterAttachmentsForProvider,
  seedTabForOrganizationSession,
  MAX_OPEN_TABS,
  type TabRegistry,
  type TabState,
} from "./tabState.js";
import type { UpdateStatus } from "../updateManager.js";
import type {
  ListProvidersResult,
  AddKeyParams,
  AddKeyResult,
  KeyRow,
  UpdateKeyParams,
  ImportPreviewResult,
  ImportKeyEntry,
  ImportSelectedResult,
  AddCustomProviderParams,
  DiscoverModelsParams,
  DiscoveredModel,
} from "../freellmapiKeysApi.js";
import type { RoutingSettings, UpdateRoutingParams, UpdateRoutingResult, FallbackModelRow, UpdateModelListEntry, SortPreset } from "../freellmapiFallbackApi.js";
import { estimateCostUsd } from "../../anthropicPricing.js";
import { initFreellmapiPanel, openFreellmapiPanel, closeFreellmapiPanel } from "./freellmapiPanel.js";
import { openOverlayPanel, closeOverlayPanel } from "./overlayPanel.js";
import { initFreellmapiFallbackPanel, openFreellmapiFallbackPanel, closeFreellmapiFallbackPanel } from "./freellmapiFallbackPanel.js";
import { byId, errorMessage, withBusyLabel } from "./domHelpers.js";
import { createFrameCoalescer } from "./rafCoalesce.js";
import { createStreamRenderer } from "./streamRender.js";
import { downloadLabelText, isStalled, startFailureMessage } from "./downloadText.js";
import { summarizeToolCall, fullCallText, containsHiddenCharacters, describeSkillApproval } from "./toolSummary.js";
import { nextPinned } from "./streamScroll.js";
import { createDebouncer } from "./debounce.js";
import { formatDoneLine } from "./doneLine.js";
import { formatPerfBadge } from "./perfBadge.js";
import { formatBackgroundBadge } from "./backgroundBadge.js";
import { dataNoticeFor, type ModelDestination } from "./dataNotice.js";
import { updateUiFor, type UpdateSource } from "./updateUi.js";
import { initCommandRulesPanel, refreshCommandRulesPanel } from "./commandRulesPanel.js";
import { renderTodoList } from "./todoListView.js";
import { initAboutPanel, openAboutPanel, closeAboutPanel, isAboutPanelOpen, setAboutWorkspaceText, setAboutHardwareText, type AboutPanelDeps } from "./aboutPanel.js";
import { initMcpServersPanel, openMcpServersPanel, closeMcpServersPanel, isMcpServersPanelOpen, type McpServersPanelDeps } from "./mcpServersPanel.js";
import { initOrganizationPanel, closeOrganizationPanel, isOrganizationPanelOpen, type OrganizationPanelDeps } from "./organizationPanel.js";
import type { Organization } from "../../organizationTask.js";
import { renderDiff } from "./diffView.js";
import { renderMarkdown } from "./markdownToDom.js";
import { loadSidebarCollapsed, saveSidebarCollapsed } from "./sidebarToggle.js";
import {
  initChangesPanel,
  isChangesPanelOpen,
  closeChangesPanel,
  setViewChangesButtonVisible,
  resetChangesPanel,
  type ChangesPanelDeps,
} from "./changesPanel.js";
import { initCommandPalette, isCommandPaletteOpen, closeCommandPalette, type CommandPaletteDeps } from "./commandPalette.js";
import { initAuthPanel, renderAuthState, refreshGithubStatus, loadGithubClientIdSettings, type AuthPanelDeps } from "./authPanel.js";
import { initUpdateBanner } from "./updateBanner.js";
import {
  initOnboarding,
  markFirstTaskSent,
  updateExamplePromptsVisibility,
  dismissOnboarding,
  dismissWhatsNew,
  isOnboardingOpen,
  isWhatsNewOpen,
  focusOnboardingDismiss,
  focusWhatsNewDismiss,
  ONBOARDING_SEEN_KEY,
} from "./onboarding.js";
import { MODE_LABELS } from "../modeLabels.js";
import { ipcErrorText } from "./ipcErrorText.js";
import { EMBEDDED_MODELS, DEFAULT_EMBEDDED_MODEL, describeEmbeddedModel, type EmbeddedModelId, type ModelCategory } from "../../models.js";
import type { HfSearchResult } from "../modelSearch.js";

interface HardwareInfo {
  totalRamBytes: number;
  gpu: string | false;
  vramBytes: number;
  recommended: string;
}

interface DownloadProgress {
  totalSize: number;
  downloadedSize: number;
}

interface AuthIdentity {
  email: string;
  name: string;
  pictureUrl: string | null;
}
type SignInResult = AuthIdentity | { error: string };
export type AuthStatus = { signedIn: false } | ({ signedIn: true } & AuthIdentity);

export interface SessionIndexEntry {
  id: string;
  title: string;
  updatedAt: number;
  ownerEmail: string | null;
  /** Correctness audit finding (session Medium #4): true while this session has an unanswered permission/plan approval no tab may be open to answer — e.g. its tab was closed mid-task. */
  waitingForApproval: boolean;
}

/** Mirrors sessionStore.ts's PersistedProviderConfig — deliberately never carries an apiKey (see that type's own doc comment). */
interface PersistedProviderConfig {
  kind: "openai-compatible" | "embedded" | "anthropic" | "openai" | "gemini" | "freellmapi";
  model?: string;
  baseUrl?: string;
  size?: string;
}

interface SessionRecord {
  id: string;
  title: string;
  messages: ChatMessage[];
  events: AgentEvent[];
  createdAt: number;
  updatedAt: number;
  ownerEmail: string | null;
  /** Correctness audit finding (session High #1, #2) — see sessionStore.ts's SessionRecord for why these exist and why they're nullable. */
  provider: PersistedProviderConfig | null;
  mode: PermissionMode | null;
  planFirst: boolean;
  checkpointHash: string | null;
  /** Final-review finding C3 — see sessionStore.ts's SessionRecord for why this must travel paired with checkpointHash. */
  checkpointWorkspaceRoot: string | null;
}

interface ResumePayload {
  sessionId: string;
  initialMessages: ChatMessage[];
  priorEvents: AgentEvent[];
  title: string;
  createdAt: number;
  ownerEmail: string | null;
  checkpointHash: string | null;
  checkpointWorkspaceRoot: string | null;
}

/** The live, in-memory shape of an active session — see getLiveSessionSnapshot in sessionRegistry.ts. Unlike SessionRecord, this is available even for a session that hasn't run a task (and so hasn't hit disk) yet. */
interface LiveSessionSnapshot {
  messages: ChatMessage[];
  events: AgentEvent[];
  title: string;
  createdAt: number;
  ownerEmail: string | null;
  workspaceRoot: string;
}

export type McpServerStatus = { state: "connecting" } | { state: "connected"; toolCount: number } | { state: "failed"; error: string };

interface AgentBridge {
  startSession(config: SessionConfig, resume?: ResumePayload): Promise<{ sessionId: string; workspaceRoot: string; checkpointHash: string | null }>;
  runTask(sessionId: string, task: string, attachments?: { images?: AttachedImage[]; textAttachments?: AttachedText[] }): Promise<void>;
  listMentionFiles(sessionId: string): Promise<string[]>;
  pickAttachments(limit?: number): Promise<{ attachments: PickedAttachment[]; errors: { name: string; error: string }[]; skipped: number }>;
  respondPermission(sessionId: string, callId: string, approved: boolean, approvedHunkIds?: number[], remember?: boolean): Promise<void>;
  listCommandRules(workspaceRoot: string): Promise<string[]>;
  removeCommandRule(workspaceRoot: string, command: string): Promise<void>;
  respondPlan(sessionId: string, approved: boolean): Promise<void>;
  cancelSession(sessionId: string): Promise<void>;
  stopTask(sessionId: string): Promise<void>;
  getCheckpoint(sessionId: string): Promise<string | null>;
  revertCheckpoint(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  getChanges(sessionId: string): Promise<{ ok: true; changes: FileChangeWithDiff[] } | { ok: false; error: string }>;
  pickWorkspace(): Promise<string | null>;
  onEvent(callback: (sessionId: string, event: AgentEvent) => void): () => void;
  onDownloadProgress(callback: (status: DownloadProgress) => void): () => void;
  listCachedModels(): Promise<Record<string, boolean>>;
  cachedModelSizes(): Promise<Record<string, number>>;
  deleteCachedModel(id: string): Promise<boolean>;
  searchHfModels(query: string): Promise<HfSearchResult>;
  cancelDownload(): Promise<void>;
  getHardwareInfo(): Promise<HardwareInfo>;
  getDiagnostics(): Promise<{ appVersion: string; platform: string; osRelease: string; arch: string }>;
  logRendererError(entry: { kind: string; message: string; stack?: string }): Promise<void>;
  openErrorLog(): Promise<void>;
  /** True only in the Microsoft Store build. */
  canRateOnStore(): Promise<boolean>;
  /** Opens the Store review page for this app. Does nothing outside the Store build. */
  rateOnStore(): Promise<void>;
  googleSignIn(): Promise<SignInResult>;
  githubConnect(): Promise<{ login: string } | { error: string }>;
  githubStatus(): Promise<{ connected: true; login: string } | { connected: false }>;
  githubDisconnect(): Promise<void>;
  getGithubSettings(): Promise<{ clientId: string; envOverride: boolean }>;
  saveGithubSettings(settings: { clientId: string }): Promise<void>;
  onGithubDeviceCode(callback: (code: { userCode: string; verificationUri: string }) => void): () => void;
  signOut(): Promise<void>;
  getAuthStatus(): Promise<AuthStatus>;
  listSessions(): Promise<SessionIndexEntry[]>;
  searchSessions(query: string): Promise<SessionIndexEntry[]>;
  loadSession(id: string): Promise<SessionRecord | null>;
  getLiveSession(id: string): Promise<LiveSessionSnapshot | null>;
  updateSessionSettings(id: string, updates: { workspaceRoot?: string; mode?: PermissionMode; planFirst?: boolean }): Promise<boolean>;
  deleteSession(id: string): Promise<void>;
  onSessionsChanged(callback: () => void): () => void;
  onCloudSyncScopeWarning(callback: () => void): () => void;
  onUpdateStatus(callback: (status: UpdateStatus) => void): () => void;
  installUpdate(): Promise<void>;
  openUpdateFile(): Promise<void>;
  checkForUpdates(): Promise<void>;
  getUpdateSource(): Promise<UpdateSource>;
  listMcpServers(): Promise<{ id: string; name: string; command: string; args: string[]; status: McpServerStatus }[]>;
  addMcpServer(
    input: { name: string; command: string; args: string[]; env: Record<string, string> }
  ): Promise<{ ok: true; server: { id: string; name: string; command: string; args: string[]; status: McpServerStatus } } | { ok: false; error: string }>;
  testMcpServer(input: { name: string; command: string; args: string[]; env: Record<string, string> }): Promise<{ ok: true; toolCount: number } | { ok: false; error: string }>;
  removeMcpServer(id: string): Promise<void>;
  onMcpServerStatusChanged(callback: (payload: { id: string; status: McpServerStatus }) => void): () => void;
  getGoogleSettings(): Promise<{ clientId: string; hasSecret: boolean; envOverride: boolean }>;
  saveGoogleSettings(settings: { clientId: string; clientSecret?: string }): Promise<void>;
  getAnthropicSettings(): Promise<{ hasKey: boolean; envOverride: boolean }>;
  saveAnthropicSettings(settings: { apiKey?: string }): Promise<void>;
  getOpenAISettings(): Promise<{ hasKey: boolean; envOverride: boolean }>;
  saveOpenAISettings(settings: { apiKey?: string }): Promise<void>;
  getGeminiSettings(): Promise<{ hasKey: boolean; envOverride: boolean }>;
  saveGeminiSettings(settings: { apiKey?: string }): Promise<void>;
  freellmapiListProviders(): Promise<ListProvidersResult>;
  freellmapiListKeys(): Promise<KeyRow[]>;
  freellmapiAddKey(params: AddKeyParams): Promise<AddKeyResult>;
  freellmapiUpdateKey(id: number, params: UpdateKeyParams): Promise<{ success: true }>;
  freellmapiRemoveKey(id: number): Promise<{ success: true }>;
  freellmapiRevealKey(id: number): Promise<{ key: string }>;
  freellmapiPickImportFiles(): Promise<Array<{ filename: string; content: string }> | null>;
  freellmapiPreviewImport(files: Array<{ filename: string; content: string }>): Promise<ImportPreviewResult>;
  freellmapiImportSelected(keys: ImportKeyEntry[]): Promise<ImportSelectedResult>;
  freellmapiExportToFile(format: "json" | "env"): Promise<{ saved: boolean }>;
  freellmapiAddCustomProvider(params: AddCustomProviderParams): Promise<{ success: true; keyId: number }>;
  freellmapiDiscoverModels(params: DiscoverModelsParams): Promise<{ models: DiscoveredModel[] }>;
  freellmapiProbeCustomProvider(params: DiscoverModelsParams): Promise<{ ok: boolean }>;
  freellmapiFallbackGetRouting(): Promise<RoutingSettings>;
  freellmapiFallbackUpdateRouting(params: UpdateRoutingParams): Promise<UpdateRoutingResult>;
  freellmapiFallbackGetModels(): Promise<FallbackModelRow[]>;
  freellmapiFallbackUpdateModels(entries: UpdateModelListEntry[]): Promise<{ success: true }>;
  freellmapiFallbackSortModels(preset: SortPreset): Promise<{ success: true; preset: string }>;
  openExternal(url: string): Promise<void>;
  loadOrganization(workspaceRoot: string): Promise<Organization>;
  saveOrganization(workspaceRoot: string, org: Organization): Promise<{ ok: true } | { ok: false; error: string }>;
  runInitiative(workspaceRoot: string, initiativeId: string): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;
  onOrganizationSessionStarted(callback: (sessionId: string, initiativeId: string) => void): () => void;
}

declare global {
  interface Window {
    agent: AgentBridge;
  }
}

// Local-only error capture, renderer half — see errorLog.ts's doc comment
// for why this is on by default rather than opt-in. crashReporter (main
// process) only catches native crashes; these two catch plain JS errors,
// which is the more likely failure mode in a renderer this size. Registered
// early, before anything else below can throw.
window.addEventListener("error", (event) => {
  void window.agent.logRendererError({ kind: "window.onerror", message: event.message, stack: event.error?.stack });
});
window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  const message = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  void window.agent.logRendererError({ kind: "unhandledrejection", message, stack });
});

const workspacePathEl = byId<HTMLSpanElement>("workspace-path");
const chooseWorkspaceBtn = byId<HTMLButtonElement>("choose-workspace");
const externalFields = byId<HTMLDivElement>("external-fields");
const anthropicFields = byId<HTMLDivElement>("anthropic-fields");
const freellmapiFields = byId<HTMLDivElement>("freellmapi-fields");
const openFreellmapiDashboardBtn = byId<HTMLButtonElement>("open-freellmapi-dashboard");
openFreellmapiDashboardBtn.addEventListener("click", () => {
  // Readability/correctness finding (code-review-and-quality pass): this
  // used to skip closeCommandPalette() — the one call site these two
  // buttons had drifted from the other four, see closeAllFullScreenModals'
  // own doc comment below for the full story.
  if (!closeAllFullScreenModals()) return;
  void openFreellmapiPanel();
});
const openFreellmapiFallbackBtn = byId<HTMLButtonElement>("open-freellmapi-fallback-panel");
openFreellmapiFallbackBtn.addEventListener("click", () => {
  if (!closeAllFullScreenModals()) return;
  void openFreellmapiFallbackPanel();
});
const baseUrlInput = byId<HTMLInputElement>("base-url");
const externalModelInput = byId<HTMLInputElement>("external-model");
const customEmbeddedFields = byId<HTMLDivElement>("custom-embedded-fields");
const customEmbeddedUriInput = byId<HTMLInputElement>("custom-embedded-uri");
const customEmbeddedSearchInput = byId<HTMLInputElement>("custom-embedded-search");
const customEmbeddedSearchStatus = byId<HTMLDivElement>("custom-embedded-search-status");
const customEmbeddedSearchResults = byId<HTMLUListElement>("custom-embedded-search-results");
/** The default quant filled in when a search result is picked — every one of this app's curated EMBEDDED_MODELS entries already uses this exact quant, so it's the safest guess across GGUF repos generally. The field stays editable if a particular repo doesn't ship it. */
const DEFAULT_SEARCH_QUANT = "Q4_K_M";
const modelSelect = byId<HTMLSelectElement>("model-select");
// Anthropic models offered in the Cloud group — curated here (not
// user-typed like the custom-server option) since they all share the same
// saved API key and just pick which model id gets sent per request.
const ANTHROPIC_MODELS: Record<string, { name: string; note: string }> = {
  "claude-sonnet-5": { name: "Claude Sonnet 5", note: "balanced quality and cost — default" },
  "claude-opus-5": { name: "Claude Opus 5", note: "most capable, higher cost" },
  "claude-haiku-4-5": { name: "Claude Haiku 4.5", note: "fastest, lowest cost" },
};
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5";
const OPENAI_MODELS: Record<string, { name: string; note: string }> = {
  "gpt-5.5": { name: "GPT-5.5", note: "balanced quality and cost — default" },
  "gpt-5.6-sol": { name: "GPT-5.6 Sol", note: "most capable, higher cost" },
  "gpt-5-nano": { name: "GPT-5 Nano", note: "fastest, lowest cost" },
};
const DEFAULT_OPENAI_MODEL = "gpt-5.5";
const GEMINI_MODELS: Record<string, { name: string; note: string }> = {
  "gemini-3.8-flash": { name: "Gemini 3.8 Flash", note: "free tier available, balanced — default" },
  "gemini-3.1-pro": { name: "Gemini 3.1 Pro", note: "preview, most capable" },
  "gemini-3.5-flash-lite": { name: "Gemini 3.5 Flash-Lite", note: "free tier available, highest free daily quota" },
};
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const CUSTOM_SERVER_VALUE = "custom-server";
const CUSTOM_EMBEDDED_VALUE = "custom-embedded";
const FREELLMAPI_VALUE = "freellmapi-auto";
const modeSelect = byId<HTMLSelectElement>("mode");
const planFirstCheckbox = byId<HTMLInputElement>("plan-first");
const modeDescription = byId<HTMLSpanElement>("mode-description");
const startSessionBtn = byId<HTMLButtonElement>("start-session");
const startError = byId<HTMLDivElement>("start-error");
/** The only place that writes the message under Start session, so a quiet note never leaves its styling on a later error. */
function setStartError(text: string, isNote = false): void {
  startError.textContent = text;
  startError.classList.toggle("is-note", isNote);
}
const taskInput = byId<HTMLTextAreaElement>("task-input");
const runTaskBtn = byId<HTMLButtonElement>("run-task");
const stopTaskBtn = byId<HTMLButtonElement>("stop-task");
const queuedFollowupHint = byId<HTMLDivElement>("queued-followup-hint");
const preSendCostEstimate = byId<HTMLDivElement>("pre-send-cost-estimate");
const attachFileBtn = byId<HTMLButtonElement>("attach-file");
const attachmentChipsRow = byId<HTMLDivElement>("attachment-chips");
const eventLog = byId<HTMLDivElement>("event-log");
/** The element that actually scrolls the conversation: #event-log only holds the content, #log-section around it has the scrollbar. */
const logScroller = byId<HTMLElement>("log-section");
const welcome = byId<HTMLElement>("welcome");
const welcomeDetail = byId<HTMLElement>("welcome-detail");
const emptyState = byId<HTMLDivElement>("empty-state");
const freellmapiPanelEl = byId<HTMLDivElement>("freellmapi-panel");
const freellmapiFallbackPanelEl = byId<HTMLDivElement>("freellmapi-fallback-panel");
const settingsToggle = byId<HTMLButtonElement>("settings-toggle");
const settingsPanel = byId<HTMLDivElement>("settings-panel");
const settingsClose = byId<HTMLButtonElement>("settings-close");
const settingsCloseX = byId<HTMLButtonElement>("settings-close-x");
const settingsClientIdInput = byId<HTMLInputElement>("settings-client-id");
const settingsClientSecretInput = byId<HTMLInputElement>("settings-client-secret");
const settingsEnvOverrideNotice = byId<HTMLDivElement>("settings-env-override");
const settingsError = byId<HTMLDivElement>("settings-error");
const settingsSaved = byId<HTMLDivElement>("settings-saved");
const settingsSaveBtn = byId<HTMLButtonElement>("settings-save");
const anthropicApiKeyInput = byId<HTMLInputElement>("anthropic-api-key");
const anthropicEnvOverrideNotice = byId<HTMLDivElement>("anthropic-env-override");
const anthropicSettingsError = byId<HTMLDivElement>("anthropic-settings-error");
const anthropicSettingsSaved = byId<HTMLDivElement>("anthropic-settings-saved");
const anthropicSettingsSaveBtn = byId<HTMLButtonElement>("anthropic-settings-save");
const openaiApiKeyInput = byId<HTMLInputElement>("openai-api-key");
const openaiEnvOverrideNotice = byId<HTMLDivElement>("openai-env-override");
const openaiSettingsError = byId<HTMLDivElement>("openai-settings-error");
const openaiSettingsSaved = byId<HTMLDivElement>("openai-settings-saved");
const openaiSettingsSaveBtn = byId<HTMLButtonElement>("openai-settings-save");
const geminiApiKeyInput = byId<HTMLInputElement>("gemini-api-key");
const geminiEnvOverrideNotice = byId<HTMLDivElement>("gemini-env-override");
const geminiSettingsError = byId<HTMLDivElement>("gemini-settings-error");
const geminiSettingsSaved = byId<HTMLDivElement>("gemini-settings-saved");
const geminiSettingsSaveBtn = byId<HTMLButtonElement>("gemini-settings-save");
const downloadProgressRow = byId<HTMLDivElement>("download-progress");
const downloadBarFill = byId<HTMLDivElement>("download-bar-fill");
const downloadLabel = byId<HTMLSpanElement>("download-label");
const cancelDownloadBtn = byId<HTMLButtonElement>("cancel-download");
const activeModelBadge = byId<HTMLDivElement>("active-model-badge");
const usageBadge = byId<HTMLSpanElement>("usage-badge");
const perfBadge = byId<HTMLSpanElement>("perf-badge");
const backgroundBadge = byId<HTMLSpanElement>("background-badge");
const dataNotice = byId<HTMLParagraphElement>("data-notice");
const editSettingsBtn = byId<HTMLButtonElement>("edit-settings");
const revertCheckpointBtn = byId<HTMLButtonElement>("revert-checkpoint");
const downloadedModelsList = byId<HTMLUListElement>("downloaded-models-list");
const downloadedModelsEmpty = byId<HTMLDivElement>("downloaded-models-empty");
const sidebarSessionList = byId<HTMLDivElement>("session-list");
const sessionListEmpty = byId<HTMLDivElement>("session-list-empty");
const sessionSearchInput = byId<HTMLInputElement>("session-search");
const newSessionBtn = byId<HTMLButtonElement>("new-session-btn");
const setupSection = byId<HTMLElement>("setup");
const statusWorkspaceEl = byId<HTMLSpanElement>("status-workspace");
const themeSelect = byId<HTMLSelectElement>("theme-select");
const tabStripList = byId<HTMLDivElement>("tab-strip-list");
const tabStripNew = byId<HTMLButtonElement>("tab-strip-new");
const tabStripCapMessage = byId<HTMLDivElement>("tab-strip-cap-message");

// Theme (Studio Dark / Studio Light / Warm Dark / Mono Ink / OLED Black / Light) — a per-viewer UI preference only, so
// localStorage is the right tool here (same reasoning as the onboarding
// seen-flag above), not the main-process settings store the API keys use.
const THEME_KEY = "localagent:theme";
const DEFAULT_THEME = "studio-dark";
function applyTheme(theme: string): void {
  document.documentElement.setAttribute("data-theme", theme);
}
function loadTheme(): string {
  try {
    return localStorage.getItem(THEME_KEY) ?? DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}
const initialTheme = loadTheme();
applyTheme(initialTheme);
themeSelect.value = initialTheme;
themeSelect.addEventListener("change", () => {
  applyTheme(themeSelect.value);
  try {
    localStorage.setItem(THEME_KEY, themeSelect.value);
  } catch {
    // Best-effort — if this fails, the theme just resets next launch; not worth surfacing an error for.
  }
});

// Sidebar collapse/expand — purely a display toggle over the existing
// sessions sidebar (search/list/new-session button all untouched); the
// activity-bar's own icon stays visible even when the sidebar itself is
// hidden, so there's always a way back. Same persisted-preference pattern
// as the theme above.
const sidebarEl = byId<HTMLElement>("sidebar");
const sidebarToggleBtn = byId<HTMLButtonElement>("sidebar-toggle");
function applySidebarCollapsed(collapsed: boolean): void {
  sidebarEl.hidden = collapsed;
  sidebarToggleBtn.setAttribute("aria-pressed", String(collapsed));
}
applySidebarCollapsed(loadSidebarCollapsed(localStorage));
function toggleSidebar(): void {
  const collapsed = !sidebarEl.hidden;
  applySidebarCollapsed(collapsed);
  saveSidebarCollapsed(localStorage, collapsed);
}
sidebarToggleBtn.addEventListener("click", toggleSidebar);
// A keyboard shortcut for the same toggle — same Cmd/Ctrl+<key> convention
// as the command palette's own Cmd/Ctrl+K (commandPalette.ts), and the
// same key VS Code/Slack use for their own sidebar toggle. A user-reported
// live issue where a real mouse/trackpad click on the icon sometimes
// didn't register (not reproducible in testing — synthetic clicks, a real
// OS-level simulated click with hit-testing, and the exact installed
// build all worked correctly) makes a second, independent way to trigger
// this worth having regardless of whatever that turns out to be.
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
    e.preventDefault();
    toggleSidebar();
  }
});

/** Sets both the setup form's workspace text and its collapsed status-bar echo shown once a session is active — kept in one place so the two never drift apart. */
function setWorkspaceText(text: string): void {
  workspacePathEl.textContent = text;
  statusWorkspaceEl.textContent = text;
}

// Declared here (rather than beside renderTabStrip below, which uses it)
// because renderTabStrip is called synchronously from the module-state
// block just below — a module-level `const` referenced before its own
// declaration's line throws (temporal dead zone), even though the
// function that reads it is itself hoisted.
const DOT_GLYPH: Record<ReturnType<typeof tabDotState>, string> = {
  unconfigured: "○",
  idle: "○",
  running: "●",
  "waiting-approval": "◐",
  done: "✓",
  error: "✕",
};

/** Screen-reader text for the same dot state DOT_GLYPH renders as a shape — the glyph alone has no accessible name. */
const DOT_LABEL: Record<ReturnType<typeof tabDotState>, string> = {
  unconfigured: "Not started",
  idle: "Idle",
  running: "Running",
  "waiting-approval": "Waiting for approval",
  done: "Done",
  error: "Error",
};

let hardwareInfo: HardwareInfo | null = null;
const toolCards = new Map<string, HTMLElement>();
let streamingTextEl: HTMLElement | null = null;
/** The full text of the reply that is streaming in now: the element shows it as drawn markdown, so the raw text is kept here. */
let streamingRaw = "";
/** The "Thinking…" line shown while the model has not answered yet. */
let thinkingLineEl: HTMLElement | null = null;
/** False once the reader scrolls up during a reply: the log then stops following the end. */
let pinnedToBottom = true;
/** Where the app itself last scrolled the log to. A scroll event above this is the reader's own. */
let lastAutoScrollTop = 0;
const streamingToolCards: HTMLElement[] = [];
let toolCallsSeenThisTurn = 0;
const tabRegistry: TabRegistry = createTabRegistry();
// Global launch behavior (see plan Global Constraints): the app always has
// at least one tab, even though open tabs are never restored across a
// relaunch — this is a brand-new, unconfigured one every time.
openNewTab(tabRegistry);
renderTabStrip();

/** Throws if called before the first tab exists — which, given the openNewTab() call directly above and closeTab() never running before then, is only reachable if this module's own invariant is broken. Every call site below already assumes a tab exists (matching every existing `if (!sessionId) return;` guard's assumption that setup has happened), so a thrown error here surfaces a real bug immediately instead of silently no-oping deep in some handler. */
function requireActiveTab(): TabState {
  const tab = activeTab(tabRegistry);
  if (!tab) throw new Error("No active tab — this should be unreachable (see requireActiveTab's doc comment).");
  return tab;
}

/**
 * Running total for the active session, rebuilt from scratch by clearEventLog
 * (both on a fresh/switched session and right before a resumed session's
 * history replays through renderEvent) — never mutated any other way, so a
 * resumed session's badge always reflects that session's own real history,
 * not whatever leaked over from the previous one.
 *
 * `knownCostUsd` accumulates INCREMENTALLY, one usage event at a time, each
 * priced at that event's OWN `model` — never recomputed from the lifetime
 * token totals against a single rate. That distinction matters because a
 * session can switch Anthropic models partway through (Edit settings…),
 * and each usage event already carries the model that was actually active
 * for that specific turn; re-pricing the whole history at whichever model
 * happens to be active now would silently mis-price every token spent
 * under a previous model. `hasUnknownPricedUsage` degrades the badge to
 * token-counts-only (no dollar figure) the moment any turn's model isn't
 * in the pricing table — a partial dollar total that silently excludes
 * some real spend would be worse than no dollar total at all.
 */
let sessionUsage = { inputTokens: 0, outputTokens: 0, knownCostUsd: 0, hasUnknownPricedUsage: false };

function formatTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(tokens);
}

/**
 * ~4 characters per token is the standard rough-estimate ratio for English
 * text (no real tokenizer is a dependency of this project, and adding one
 * just for a pre-send estimate isn't worth it — see formatTokenCount's own
 * sibling sessionUsage, which uses the API's real post-response token
 * counts and needs no heuristic at all).
 */
const ESTIMATED_CHARS_PER_TOKEN = 4;

/**
 * Updates the composer's live pre-send estimate from the task text alone —
 * deliberately INPUT-only: how long the model's reply will be (the other
 * half of a real request's cost) isn't knowable before sending, so showing
 * a made-up output number would be worse than not showing one. Only shown
 * for an Anthropic-backed session, the only provider with real pricing
 * data (estimateCostUsd) — other providers either have no usage-based
 * pricing or aren't metered by this app at all.
 */
function updatePreSendCostEstimate(): void {
  const tab = activeTab(tabRegistry);
  const text = taskInput.value;
  if (!tab?.activeProvider || tab.activeProvider.kind !== "anthropic" || !text.trim()) {
    preSendCostEstimate.hidden = true;
    return;
  }
  const estimatedTokens = Math.ceil(text.length / ESTIMATED_CHARS_PER_TOKEN);
  const modelId = tab.activeProvider.model ?? DEFAULT_ANTHROPIC_MODEL;
  const cost = estimateCostUsd(modelId, estimatedTokens, 0);
  if (cost === null) {
    preSendCostEstimate.hidden = true;
    return;
  }
  preSendCostEstimate.textContent = `Est. input cost: ~$${cost.toFixed(4)} (≈${formatTokenCount(estimatedTokens)} tokens, output not included)`;
  preSendCostEstimate.hidden = false;
}

const MAX_ATTACHMENTS_PER_TASK = 5;

/**
 * Builds one chip — shared by the composer's removable row (Step 3 below)
 * and the read-only copy shown under a sent task's `.log-task` bubble
 * (Step 5), so what a chip looks like is defined in exactly one place.
 * `onRemove` omitted means read-only: no × button.
 */
function buildAttachmentChip(attachment: PickedAttachment, onRemove?: () => void): HTMLElement {
  const chip = document.createElement("span");
  chip.className = "attachment-chip";
  const icon = document.createElement("span");
  icon.className = "attachment-chip-icon";
  icon.textContent = attachment.kind === "image" ? "🖼" : "📄";
  chip.appendChild(icon);
  const label = document.createElement("span");
  label.textContent = attachment.name;
  chip.appendChild(label);
  if (attachment.kind === "text" && attachment.truncated) {
    const badge = document.createElement("span");
    badge.className = "attachment-chip-truncated";
    badge.textContent = "truncated";
    chip.appendChild(badge);
  }
  if (onRemove) {
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "attachment-chip-remove";
    removeBtn.textContent = "×";
    removeBtn.setAttribute("aria-label", `Remove ${attachment.name}`);
    removeBtn.addEventListener("click", onRemove);
    chip.appendChild(removeBtn);
  }
  return chip;
}

/** Rebuilds the composer's chip row from `pendingAttachments` — called after every add/remove, same "just re-render from state" pattern renderSessionList already uses for the sidebar. */
function renderAttachmentChips(): void {
  const tab = requireActiveTab();
  attachmentChipsRow.innerHTML = "";
  attachmentChipsRow.hidden = tab.pendingAttachments.length === 0;
  for (const [index, attachment] of tab.pendingAttachments.entries()) {
    attachmentChipsRow.appendChild(
      buildAttachmentChip(attachment, () => {
        tab.pendingAttachments = tab.pendingAttachments.filter((_, i) => i !== index);
        renderAttachmentChips();
      })
    );
  }
}

attachFileBtn.addEventListener("click", () => {
  void withBusyLabel(attachFileBtn, "…", async () => {
    const remaining = MAX_ATTACHMENTS_PER_TASK - requireActiveTab().pendingAttachments.length;
    if (remaining <= 0) {
      logLine(`[attachments] Already at the ${MAX_ATTACHMENTS_PER_TASK}-attachment limit for this task — remove one before adding another.`, "log-error");
      return;
    }
    const { attachments, errors, skipped } = await window.agent.pickAttachments(remaining);
    for (const err of errors) {
      logLine(`[attachments] Couldn't attach ${err.name}: ${err.error}`, "log-error");
    }
    if (skipped > 0) {
      // Informational, not an error — the picked files are fine, the
      // 5-attachment cap is just already-documented product behavior.
      logLine(`[attachments] Only added ${attachments.length} of ${attachments.length + skipped} picked files — the ${MAX_ATTACHMENTS_PER_TASK}-attachment limit was reached.`, "log-status");
    }
    const tab = requireActiveTab();
    // The embedded local model has no vision capability at all (see
    // filterAttachmentsForProvider) — attaching a screenshot to it used to
    // get silently sent and come back as the model's own confused "I can't
    // see images" reply instead of a clear reason up front. Text
    // attachments are unaffected: every provider, embedded included, can
    // use plain text fine.
    const { accepted, rejected } = filterAttachmentsForProvider(attachments, tab.activeProvider ?? tab.provider);
    for (const r of rejected) {
      logLine(`[attachments] Couldn't attach ${r.name}: ${r.reason}`, "log-error");
    }
    tab.pendingAttachments = [...tab.pendingAttachments, ...accepted];
    renderAttachmentChips();
  });
});

/** The workspace/provider/mode controls that lock once a session starts — shared by beginSession's success path, resetToSetup, and the edit-settings toggle so the same list isn't repeated three times. */
function setSetupControlsDisabled(disabled: boolean): void {
  chooseWorkspaceBtn.disabled = disabled;
  modelSelect.disabled = disabled;
  modeSelect.disabled = disabled;
  baseUrlInput.disabled = disabled;
  externalModelInput.disabled = disabled;
  customEmbeddedUriInput.disabled = disabled;
  customEmbeddedSearchInput.disabled = disabled;
  planFirstCheckbox.disabled = disabled;
}

/**
 * The composer's running-vs-idle chrome: while a task is running, runTaskBtn
 * stays enabled but relabels to "Queue" (its click handler branches on
 * tab.running — see its own listener below) rather than being disabled
 * outright, since there's otherwise no way to capture a follow-up thought
 * typed mid-task; the Stop button and its hint appear alongside it. Reused
 * by every site that already manages tab.running transitions for the
 * active tab (the click handler itself, renderEvent's "done" case, the
 * send-failure catch block, and tab-switch/replay's authoritative
 * recomputation), so the three controls can never drift out of sync with
 * each other the way three separately-maintained toggles eventually would.
 */
function setRunningComposerState(running: boolean): void {
  runTaskBtn.textContent = running ? "Queue" : "Run";
  stopTaskBtn.hidden = !running;
  queuedFollowupHint.hidden = !running;
}

// One dropdown, one source of truth for "which model" — previously a
// separate "Advanced" disclosure held radio buttons that silently
// overrode this select's own visible value once expanded. Every choice
// (embedded, Claude, or a custom server) now lives here as a single flat
// list of options, grouped by kind.
const EMBEDDED_CATEGORY_LABELS: Record<ModelCategory, string> = { coding: "Coding", chat: "Chat", reasoning: "Research & Reasoning" };
for (const category of Object.keys(EMBEDDED_CATEGORY_LABELS) as ModelCategory[]) {
  const group = document.createElement("optgroup");
  group.label = EMBEDDED_CATEGORY_LABELS[category];
  for (const id of Object.keys(EMBEDDED_MODELS) as EmbeddedModelId[]) {
    const info = EMBEDDED_MODELS[id];
    if (info.category !== category) continue;
    const option = document.createElement("option");
    option.value = id;
    option.textContent = `${info.name} — ${info.sizeNote}`;
    if (id === DEFAULT_EMBEDDED_MODEL) option.selected = true;
    group.appendChild(option);
  }
  modelSelect.appendChild(group);
}

const cloudGroup = document.createElement("optgroup");
cloudGroup.label = "Cloud";
// Note: none of these get `.selected = true` — the embedded default
// option (set above) stays the page's initial selection, same as before
// this group had more than one entry. DEFAULT_ANTHROPIC_MODEL only matters
// once the Cloud group itself is chosen (see deriveProviderConfigFromForm).
for (const [id, info] of Object.entries(ANTHROPIC_MODELS)) {
  const option = document.createElement("option");
  option.value = id;
  option.textContent = `${info.name} (Anthropic API) — ${info.note}`;
  cloudGroup.appendChild(option);
}
for (const [id, info] of Object.entries(OPENAI_MODELS)) {
  const option = document.createElement("option");
  option.value = id;
  option.textContent = `${info.name} (OpenAI API) — ${info.note}`;
  cloudGroup.appendChild(option);
}
for (const [id, info] of Object.entries(GEMINI_MODELS)) {
  const option = document.createElement("option");
  option.value = id;
  option.textContent = `${info.name} (Gemini API) — ${info.note}`;
  cloudGroup.appendChild(option);
}
{
  const option = document.createElement("option");
  option.value = FREELLMAPI_VALUE;
  option.textContent = "Free-tier router (34 providers, auto-fallback)";
  cloudGroup.appendChild(option);
}
modelSelect.appendChild(cloudGroup);

const customGroup = document.createElement("optgroup");
customGroup.label = "Custom";
const customOption = document.createElement("option");
customOption.value = CUSTOM_SERVER_VALUE;
customOption.textContent = "Custom server (Ollama, LM Studio, vLLM)…";
customGroup.appendChild(customOption);
const customEmbeddedOption = document.createElement("option");
customEmbeddedOption.value = CUSTOM_EMBEDDED_VALUE;
customEmbeddedOption.textContent = "Custom local model (Hugging Face GGUF)…";
customGroup.appendChild(customEmbeddedOption);
modelSelect.appendChild(customGroup);

for (const mode of Object.keys(MODE_LABELS) as PermissionMode[]) {
  const option = document.createElement("option");
  option.value = mode;
  option.textContent = MODE_LABELS[mode].label;
  if (mode === "DEFAULT") option.selected = true;
  modeSelect.appendChild(option);
}
function updateModeDescription() {
  modeDescription.textContent = MODE_LABELS[modeSelect.value as PermissionMode].description;
}
modeSelect.addEventListener("change", () => {
  updateModeDescription();
  captureFormIntoTab();
});
updateModeDescription();

/** Shows/hides the two fields that only apply to one specific model-select value each — everything else needs neither. */
function updateModelDependentFields() {
  externalFields.hidden = modelSelect.value !== CUSTOM_SERVER_VALUE;
  customEmbeddedFields.hidden = modelSelect.value !== CUSTOM_EMBEDDED_VALUE;
  anthropicFields.hidden = !(modelSelect.value in ANTHROPIC_MODELS);
  freellmapiFields.hidden = modelSelect.value !== FREELLMAPI_VALUE;
  const value = modelSelect.value;
  const destination: ModelDestination = value in ANTHROPIC_MODELS ? "anthropic" : value in OPENAI_MODELS ? "openai" : value in GEMINI_MODELS ? "gemini" : value === FREELLMAPI_VALUE ? "router" : value === CUSTOM_SERVER_VALUE ? "custom-server" : "local";
  const notice = dataNoticeFor(destination);
  dataNotice.hidden = notice === null;
  dataNotice.textContent = notice ?? "";
}
modelSelect.addEventListener("change", () => {
  updateModelDependentFields();
  captureFormIntoTab();
});
updateModelDependentFields();

// The other three controls syncFormFromTab restores. Without these, the
// active tab's stored provider/mode/planFirst silently drift away from what
// the form actually shows the moment the user touches any of them — which is
// what made switching tabs reset a configured tab back to the embedded
// defaults, and made "Apply changes" on a running session compare a reset
// form against the real running provider and destructively restart it.
planFirstCheckbox.addEventListener("change", () => captureFormIntoTab());
baseUrlInput.addEventListener("input", () => captureFormIntoTab());
externalModelInput.addEventListener("input", () => captureFormIntoTab());
customEmbeddedUriInput.addEventListener("input", () => captureFormIntoTab());

/** Renders (or clears) the Hugging Face search results list under the search box. */
function renderHfSearchResults(result: HfSearchResult): void {
  customEmbeddedSearchResults.innerHTML = "";
  if (!result.ok) {
    customEmbeddedSearchStatus.textContent = `Search failed: ${result.error}`;
    customEmbeddedSearchResults.hidden = true;
    return;
  }
  if (result.results.length === 0) {
    customEmbeddedSearchStatus.textContent = customEmbeddedSearchInput.value.trim() ? "No matching models found." : "";
    customEmbeddedSearchResults.hidden = true;
    return;
  }
  customEmbeddedSearchStatus.textContent = "";
  for (const model of result.results) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${model.id} — ${model.downloads.toLocaleString()} downloads`;
    button.addEventListener("click", () => {
      customEmbeddedUriInput.value = `hf:${model.id}:${DEFAULT_SEARCH_QUANT}`;
      captureFormIntoTab();
      customEmbeddedSearchInput.value = "";
      customEmbeddedSearchStatus.textContent = "";
      customEmbeddedSearchResults.innerHTML = "";
      customEmbeddedSearchResults.hidden = true;
    });
    item.appendChild(button);
    customEmbeddedSearchResults.appendChild(item);
  }
  customEmbeddedSearchResults.hidden = false;
}

let hfSearchDebounce: ReturnType<typeof setTimeout> | undefined;
let hfSearchToken = 0;
customEmbeddedSearchInput.addEventListener("input", () => {
  const query = customEmbeddedSearchInput.value.trim();
  if (hfSearchDebounce) clearTimeout(hfSearchDebounce);
  if (!query) {
    customEmbeddedSearchStatus.textContent = "";
    customEmbeddedSearchResults.hidden = true;
    customEmbeddedSearchResults.innerHTML = "";
    return;
  }
  customEmbeddedSearchStatus.textContent = "Searching…";
  const thisToken = ++hfSearchToken;
  hfSearchDebounce = setTimeout(() => {
    void window.agent.searchHfModels(query).then((result) => {
      // Stale response from an earlier keystroke — a newer search has since started, ignore it.
      if (thisToken !== hfSearchToken) return;
      renderHfSearchResults(result);
    });
  }, 400);
});

/**
 * Rebuilds every EMBEDDED model option's label from scratch (base name +
 * size note, then "recommended"/"downloaded" suffixes) rather than
 * appending onto whatever text is already there — so this is safe to call
 * again after a model is deleted or a download finishes, not just once at
 * startup. The Cloud/Custom options have no such state, so they're
 * skipped (EMBEDDED_MODELS has no entry for their values).
 */
function refreshEmbeddedModelLabels(cached: Record<string, boolean>): void {
  for (const option of Array.from(modelSelect.options)) {
    const info = EMBEDDED_MODELS[option.value as EmbeddedModelId];
    if (!info) continue;
    const suffixes: string[] = [];
    if (hardwareInfo && option.value === hardwareInfo.recommended) suffixes.push("recommended for this machine");
    if (cached[option.value]) suffixes.push("downloaded");
    option.textContent = suffixes.length > 0 ? `${info.name} — ${info.sizeNote} · ${suffixes.join(", ")}` : `${info.name} — ${info.sizeNote}`;
  }
}

/** Populates the Settings panel's "Downloaded models" list — only models actually on disk, each with a Delete button. Re-fetches listCachedModels() fresh rather than trusting stale state, since this can be called after a delete or after a download completes elsewhere in the app. */
async function refreshDownloadedModelsList(): Promise<void> {
  const [cached, sizes] = await Promise.all([window.agent.listCachedModels(), window.agent.cachedModelSizes()]);
  refreshEmbeddedModelLabels(cached);

  downloadedModelsList.innerHTML = "";
  const cachedIds = (Object.keys(cached) as EmbeddedModelId[]).filter((id) => cached[id]);
  downloadedModelsEmpty.hidden = cachedIds.length > 0;

  for (const id of cachedIds) {
    const info = EMBEDDED_MODELS[id];
    const item = document.createElement("li");
    const label = document.createElement("span");
    const bytes = sizes[id];
    label.textContent = typeof bytes === "number" ? `${info.name} — ${formatBytes(bytes)} on disk` : `${info.name} — ${info.sizeNote}`;
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.textContent = "Delete";
    deleteBtn.setAttribute("aria-label", `Delete ${info.name}`);
    deleteBtn.addEventListener("click", () => {
      void withBusyLabel(deleteBtn, "Deleting…", async () => {
        await window.agent.deleteCachedModel(id);
        await refreshDownloadedModelsList();
      });
    });
    item.appendChild(label);
    item.appendChild(deleteBtn);
    downloadedModelsList.appendChild(item);
  }
}

Promise.all([window.agent.listCachedModels(), window.agent.getHardwareInfo()]).then(([cached, hw]) => {
  hardwareInfo = hw;
  const ramGb = (hw.totalRamBytes / 1024 ** 3).toFixed(0);
  setAboutHardwareText(hw.gpu ? `${ramGb}GB RAM · ${hw.gpu} GPU` : `${ramGb}GB RAM · CPU only`);
  refreshEmbeddedModelLabels(cached);
  // Onboarding-only: before the user has ever dismissed the onboarding
  // modal (i.e. this machine's very first launch), the dropdown starts on
  // whatever this hardware can run best instead of always the smallest
  // model — a one-time nudge toward better quality, not a standing
  // override of a choice the user has already made on a later launch.
  let onboardingSeenAtLoad = false;
  try {
    onboardingSeenAtLoad = localStorage.getItem(ONBOARDING_SEEN_KEY) === "1";
  } catch {
    onboardingSeenAtLoad = true;
  }
  if (!onboardingSeenAtLoad && hw.recommended in EMBEDDED_MODELS) {
    modelSelect.value = hw.recommended;
    updateModelDependentFields();
    captureFormIntoTab();
  }
});

/** Builds a GitHub "new issue" URL pre-filled with app version/OS/hardware, so a reporter doesn't have to dig this up themselves. */
async function buildReportIssueUrl(): Promise<string> {
  const diag = await window.agent.getDiagnostics();
  const hwText = hardwareInfo
    ? `${(hardwareInfo.totalRamBytes / 1024 ** 3).toFixed(0)}GB RAM, ${hardwareInfo.gpu ? `${hardwareInfo.gpu} GPU` : "CPU only"}`
    : "unknown";
  const body = [
    "**Describe the issue:**\n\n\n",
    "---",
    `App version: ${diag.appVersion}`,
    `Platform: ${diag.platform} ${diag.osRelease} (${diag.arch})`,
    `Hardware: ${hwText}`,
  ].join("\n");
  return `https://github.com/lavuchandu169/localagent/issues/new?${new URLSearchParams({ body }).toString()}`;
}

/**
 * Readability/correctness finding (code-review-and-quality pass): these
 * full-window modals (see .modal-card in styles.css) are mutually
 * exclusive — only one should ever be open at once, two stacked at once
 * reads as broken, not "extra" — so every one of the six places that
 * opens one of them closed all the others first. Six independent
 * hand-written copies of the same list had already drifted: the two
 * FreeLLMAPI open buttons (below) never closed the command palette,
 * so opening either while the palette was up left both visible at once.
 * One shared function, called from all six places, so there's exactly
 * one list to keep correct. Each individual close is still guarded by
 * its own `.hidden` check (not just a micro-optimization: closeAboutPanel
 * et al. also move focus to their toggle button, which must NOT happen
 * for a panel that wasn't actually open). Returns false if
 * closeFreellmapiFallbackPanel's own unsaved-changes confirm was
 * declined — callers must abort their own open attempt in that case,
 * same as every call site already did before this.
 */
function closeAllFullScreenModals(): boolean {
  if (isAboutPanelOpen()) closeAboutPanel();
  if (isMcpServersPanelOpen()) closeMcpServersPanel();
  if (isOrganizationPanelOpen()) closeOrganizationPanel();
  if (!settingsPanel.hidden) closeSettingsPanel();
  if (isCommandPaletteOpen()) closeCommandPalette();
  closeFreellmapiPanel();
  return closeFreellmapiFallbackPanel();
}

const aboutPanelDeps: AboutPanelDeps = { closeOtherFullScreenModals: closeAllFullScreenModals, buildReportIssueUrl };
initAboutPanel(aboutPanelDeps);
initCommandRulesPanel({ getWorkspaceRoot: () => activeTab(tabRegistry)?.workspaceRoot ?? null });

const mcpServersPanelDeps: McpServersPanelDeps = { closeOtherFullScreenModals: closeAllFullScreenModals };
initMcpServersPanel(mcpServersPanelDeps);

/**
 * Opens a real session tab for an Organization role's just-started
 * initiative session — the fix for the v1 gap where "Run as <role>" only
 * ever showed a one-line inline status with no way to approve/deny a
 * permission request (see OrganizationPanelDeps.openSessionTab's own doc
 * comment in organizationPanel.ts). Mirrors resumeSession's own live-
 * snapshot branch below (reuse the active tab if it's still unconfigured,
 * else open a new one, respecting MAX_OPEN_TABS) but seeds the tab via
 * seedTabForOrganizationSession instead of copying a LiveSessionSnapshot's
 * events — there's no prior history yet, only the composed task the role
 * was started with. Once tab.sessionId is set here, every subsequent
 * agent:event for this session is already routed into it automatically by
 * the top-level window.agent.onEvent handler below (routeEvent looks tabs
 * up purely by sessionId, with no idea which panel opened them) — nothing
 * else is needed for its permission requests/diffs to render and be
 * answerable exactly like any other session.
 */
function openOrganizationSessionTab(params: { sessionId: string; workspaceRoot: string; task: string; title: string }): void {
  // Already open — e.g. a duplicate onOrganizationSessionStarted, or the
  // user already switched to it themselves. switchToTab is the exact same
  // "focus + repaint + replay" sequence every other way of switching tabs
  // in this app already goes through, so this reuses it rather than
  // hand-rolling an equivalent one here.
  const already = findTabForSession(tabRegistry, params.sessionId);
  if (already) {
    switchToTab(already.tabId);
    return;
  }
  const current = activeTab(tabRegistry);
  const tab = current && current.sessionId === null ? current : openNewTab(tabRegistry);
  if (!tab) {
    tabStripCapMessage.hidden = false;
    return;
  }
  tabStripCapMessage.hidden = true;
  seedTabForOrganizationSession(tab, params);
  renderTabStrip();
  focusTab(tabRegistry, tab.tabId);
  renderTabStrip();
  syncFormFromTab(tab);
  clearAndReplayEventLog(tab);
  // The sidebar's "active"/"open-in-tab" markers are keyed off which tab is
  // focused and which sessions are open — both just changed, same as
  // resumeSession's own live-snapshot branch does after opening a tab.
  void refreshSessionList(sessionSearchInput.value.trim());
}

const organizationPanelDeps: OrganizationPanelDeps = {
  closeOtherFullScreenModals: closeAllFullScreenModals,
  openSessionTab: openOrganizationSessionTab,
};
initOrganizationPanel(organizationPanelDeps);

const changesPanelDeps: ChangesPanelDeps = {
  getActiveSessionId: () => activeTab(tabRegistry)?.sessionId ?? null,
  logError: (text) => logLine(text, "log-error"),
};
initChangesPanel(changesPanelDeps);

// Tracks whether the user actually typed into the secret field this time
// it was open — saving must NOT overwrite a previously-saved secret just
// because the field displays its masked placeholder unchanged.
let settingsSecretTouched = false;
settingsClientSecretInput.addEventListener("input", () => {
  settingsSecretTouched = true;
});

/**
 * Readability finding (code-review-and-quality pass): Anthropic, OpenAI,
 * and Gemini's API-key settings sections were three hand-written copies
 * of the exact same shape — a "touched" flag plus a near-identical load
 * block in openSettingsPanel and a near-identical save-button handler
 * below, differing only in which provider's get/save IPC call and which
 * four DOM elements they touched. All three providers share the same
 * `{ hasKey, envOverride }` get shape and `{ apiKey? }` save shape (see
 * the AgentBridge interface above), so one parametrized factory replaces
 * all three copies — wires the input's touched-tracking and the save
 * button's click handler itself, and returns just the one thing
 * openSettingsPanel still needs to drive: load().
 */
function createApiKeySection(opts: {
  label: string;
  input: HTMLInputElement;
  errorEl: HTMLElement;
  savedEl: HTMLElement;
  envOverrideNotice: HTMLElement;
  saveBtn: HTMLButtonElement;
  get: () => Promise<{ hasKey: boolean; envOverride: boolean }>;
  save: (apiKey: string | undefined) => Promise<void>;
}): { load: () => Promise<void> } {
  let touched = false;
  opts.input.addEventListener("input", () => {
    touched = true;
  });

  async function load(): Promise<void> {
    opts.errorEl.textContent = "";
    opts.savedEl.hidden = true;
    touched = false;
    try {
      const current = await opts.get();
      opts.input.value = "";
      opts.input.placeholder = current.hasKey ? "•••• saved" : "";
      opts.envOverrideNotice.hidden = !current.envOverride;
    } catch (err) {
      opts.errorEl.textContent = `Could not load ${opts.label} settings: ${errorMessage(err)}`;
    }
  }

  opts.saveBtn.addEventListener("click", () => {
    opts.errorEl.textContent = "";
    opts.savedEl.hidden = true;
    void withBusyLabel(opts.saveBtn, "Saving…", async () => {
      try {
        const keyValueSent = touched ? opts.input.value.trim() : undefined;
        await opts.save(keyValueSent);
        touched = false;
        if (keyValueSent !== undefined) {
          opts.input.value = "";
          opts.input.placeholder = keyValueSent ? "•••• saved" : "";
        }
        showSavedToast(opts.savedEl);
      } catch (err) {
        opts.errorEl.textContent = errorMessage(err);
      }
    });
  });

  return { load };
}

const anthropicKeySection = createApiKeySection({
  label: "Anthropic",
  input: anthropicApiKeyInput,
  errorEl: anthropicSettingsError,
  savedEl: anthropicSettingsSaved,
  envOverrideNotice: anthropicEnvOverrideNotice,
  saveBtn: anthropicSettingsSaveBtn,
  get: () => window.agent.getAnthropicSettings(),
  save: (apiKey) => window.agent.saveAnthropicSettings({ apiKey }),
});

const openaiKeySection = createApiKeySection({
  label: "OpenAI",
  input: openaiApiKeyInput,
  errorEl: openaiSettingsError,
  savedEl: openaiSettingsSaved,
  envOverrideNotice: openaiEnvOverrideNotice,
  saveBtn: openaiSettingsSaveBtn,
  get: () => window.agent.getOpenAISettings(),
  save: (apiKey) => window.agent.saveOpenAISettings({ apiKey }),
});

const geminiKeySection = createApiKeySection({
  label: "Gemini",
  input: geminiApiKeyInput,
  errorEl: geminiSettingsError,
  savedEl: geminiSettingsSaved,
  envOverrideNotice: geminiEnvOverrideNotice,
  saveBtn: geminiSettingsSaveBtn,
  get: () => window.agent.getGeminiSettings(),
  save: (apiKey) => window.agent.saveGeminiSettings({ apiKey }),
});

async function openSettingsPanel(): Promise<void> {
  // Code-review finding (code-review-and-quality pass): this used to be 6
  // sequential bare `await`s with no try/catch anywhere in the function.
  // Any one rejecting (a single provider's IPC call failing) aborted the
  // whole function - the panel silently never finished opening, nothing
  // past the failure point ever populated, and the rejection itself was
  // unhandled. Each section already resets and (on save) reports its OWN
  // error state independently, so loading independently - one section's
  // failure never blocking the other 5 - matches how the rest of this
  // panel already behaves, not a new UI pattern.
  settingsError.textContent = "";
  settingsSaved.hidden = true;
  settingsSecretTouched = false;
  try {
    const current = await window.agent.getGoogleSettings();
    settingsClientIdInput.value = current.clientId;
    settingsClientSecretInput.value = "";
    settingsClientSecretInput.placeholder = current.hasSecret ? "•••• saved" : "";
    settingsEnvOverrideNotice.hidden = !current.envOverride;
  } catch (err) {
    settingsError.textContent = `Could not load Google settings: ${errorMessage(err)}`;
  }

  await anthropicKeySection.load();
  await openaiKeySection.load();
  await geminiKeySection.load();

  // Correctness audit finding (GitHub Medium #3): every other credential
  // section above re-reads its real stored state on every open — GitHub's
  // was only ever fetched once at launch, so a revocation detected mid-
  // session (see onGithubUnauthorized in main.ts) or a connect/disconnect
  // from another window never showed up here until the next app restart.
  try {
    await refreshGithubStatus();
  } catch (err) {
    console.error("[settings] refreshGithubStatus failed:", err);
  }
  await loadGithubClientIdSettings();

  try {
    await refreshDownloadedModelsList();
  } catch (err) {
    console.error("[settings] refreshDownloadedModelsList failed:", err);
  }
}

/** Same contract as closeAboutPanel — hide, update aria-expanded, return focus to the toggle. */
function closeSettingsPanel(): void {
  closeOverlayPanel(settingsPanel);
  settingsToggle.setAttribute("aria-expanded", "false");
  settingsToggle.focus();
}

settingsToggle.addEventListener("click", async () => {
  const opening = settingsPanel.hidden;
  if (opening) {
    if (!closeAllFullScreenModals()) return;
    await openSettingsPanel();
    await refreshCommandRulesPanel();
  }
  if (opening) openOverlayPanel(settingsPanel);
  else closeOverlayPanel(settingsPanel);
  settingsToggle.setAttribute("aria-expanded", String(opening));
  if (opening) settingsClose.focus();
});

settingsClose.addEventListener("click", closeSettingsPanel);
settingsCloseX.addEventListener("click", closeSettingsPanel);
settingsPanel.addEventListener("click", (e) => {
  if (e.target === settingsPanel) closeSettingsPanel();
});

// "Check for Updates" (Settings panel) — the manual counterpart to the
// silent automatic/periodic check updateManager.ts already runs. Feedback
// comes back through the SAME onUpdateStatus feed updateBanner.ts listens
// to; "checking"/"not-available" are only ever broadcast for a manual
// check (never the silent background one), so this listener owns exactly
// those two, while "downloading"/"ready"/"fallback" (a real update found)
// get a short status line here too, in addition to the banner it also
// opens for them.
const settingsCheckUpdatesBtn = byId<HTMLButtonElement>("settings-check-updates");
const settingsUpdateCheckStatus = byId<HTMLSpanElement>("settings-update-check-status");
settingsCheckUpdatesBtn.addEventListener("click", () => {
  settingsCheckUpdatesBtn.disabled = true;
  settingsUpdateCheckStatus.textContent = "Checking…";
  void window.agent.checkForUpdates();
});
void window.agent.getUpdateSource().then((source) => {
  const ui = updateUiFor(source);
  settingsCheckUpdatesBtn.hidden = !ui.showButton;
  if (ui.note) settingsUpdateCheckStatus.textContent = ui.note;
});
window.agent.onUpdateStatus((status) => {
  if (status.state === "checking") {
    settingsCheckUpdatesBtn.disabled = true;
    settingsUpdateCheckStatus.textContent = "Checking…";
    return;
  }
  settingsCheckUpdatesBtn.disabled = false;
  if (status.state === "not-available") {
    settingsUpdateCheckStatus.textContent = "You're on the latest version.";
  } else if (status.state === "downloading") {
    settingsUpdateCheckStatus.textContent = `Downloading update… (${status.percent}%)`;
  } else if (status.state === "ready") {
    settingsUpdateCheckStatus.textContent = `Update v${status.version} ready — restart to install.`;
  } else if (status.state === "fallback") {
    settingsUpdateCheckStatus.textContent = `Update v${status.version} available.`;
  }
});

const commandPaletteDeps: CommandPaletteDeps = {
  closeOtherFullScreenModals: closeAllFullScreenModals,
  openNewSession: () => newSessionBtn.click(),
  openSettings: () => settingsToggle.click(),
  openAbout: () => openAboutPanel(aboutPanelDeps),
  openMcpServers: () => openMcpServersPanel(mcpServersPanelDeps),
  resumeSession: (id) => void resumeSession(id),
};
initCommandPalette(commandPaletteDeps);

// Escape closes whichever of these dismissible panels/modals is currently
// open — the standard keyboard expectation. Onboarding and what's-new take
// priority since they're the only truly modal ones (block the rest of the
// page); at most one of the two is ever open at once (see
// showWhatsNewIfNeeded's own reasoning below), and neither can be open
// alongside the other dismissible panels anyway (nothing else is
// interactive until whichever modal is up gets dismissed).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (isOnboardingOpen()) dismissOnboarding();
  else if (isWhatsNewOpen()) dismissWhatsNew();
  else if (isAboutPanelOpen()) closeAboutPanel();
  else if (isMcpServersPanelOpen()) closeMcpServersPanel();
  else if (!settingsPanel.hidden) closeSettingsPanel();
  else if (isCommandPaletteOpen()) closeCommandPalette();
  else if (isChangesPanelOpen()) closeChangesPanel();
  else if (!freellmapiPanelEl.hidden) closeFreellmapiPanel();
  else if (!freellmapiFallbackPanelEl.hidden) closeFreellmapiFallbackPanel();
});

// A focus trap for the onboarding/what's-new modals specifically — they're
// the only truly modal overlays in this app, so Tab must never move focus
// out to the page behind whichever one is open. Single focusable element
// each (their own dismiss button), so trapping is just "always land back
// on it."
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  if (isOnboardingOpen()) {
    e.preventDefault();
    focusOnboardingDismiss();
  } else if (isWhatsNewOpen()) {
    e.preventDefault();
    focusWhatsNewDismiss();
  }
});

// Onboarding modal, what's-new modal, and first-task example-prompt chips —
// see onboarding.ts for all of it. initOnboarding() runs here, at the exact
// point this code used to run inline, so load-order relative to the rest
// of this file's top-level setup is unchanged.
initOnboarding();

const savedToastTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
/** Shows a "Saved." toast (fading in via .saved-toast's own animation) and auto-hides it after a few seconds — clears any timer from a previous save on the same element first, so rapid re-saves don't hide it early. */
function showSavedToast(el: HTMLElement): void {
  const existing = savedToastTimers.get(el);
  if (existing) clearTimeout(existing);
  el.hidden = false;
  savedToastTimers.set(
    el,
    setTimeout(() => {
      el.hidden = true;
      savedToastTimers.delete(el);
    }, 2500)
  );
}

settingsSaveBtn.addEventListener("click", () => {
  settingsError.textContent = "";
  settingsSaved.hidden = true;
  void withBusyLabel(settingsSaveBtn, "Saving…", async () => {
    try {
      const secretValueSent = settingsSecretTouched ? settingsClientSecretInput.value.trim() : undefined;
      await window.agent.saveGoogleSettings({
        clientId: settingsClientIdInput.value.trim(),
        clientSecret: secretValueSent,
      });
      settingsSecretTouched = false;
      if (secretValueSent !== undefined) {
        // A secret was actually sent this save — clear the plaintext out of the
        // DOM and reflect what's now stored (a real secret, or none if the user
        // cleared the field), matching openSettingsPanel's own placeholder logic.
        settingsClientSecretInput.value = "";
        settingsClientSecretInput.placeholder = secretValueSent ? "•••• saved" : "";
      }
      showSavedToast(settingsSaved);
    } catch (err) {
      settingsError.textContent = errorMessage(err);
    }
  });
});

chooseWorkspaceBtn.addEventListener("click", async () => {
  const picked = await window.agent.pickWorkspace();
  if (picked) {
    requireActiveTab().workspaceRoot = picked;
    setWorkspaceText(picked);
    setAboutWorkspaceText(picked);
  }
});

// text.delta fires once per streamed token — the highest-frequency event
// in the app. Reading scrollHeight right after appending/mutating content
// forces a synchronous layout, so calling that directly on every event
// thrashes layout once per token. Coalesced via createFrameCoalescer so
// any number of calls within one animation frame produce a single reflow.
const scrollEventLogToBottom = createFrameCoalescer(() => {
  // "instant", not the log's own smooth scrolling: a smooth scroll restarts on every
  // streamed frame and never reaches the end while text is still arriving.
  if (pinnedToBottom) {
    lastAutoScrollTop = Math.max(0, logScroller.scrollHeight - logScroller.clientHeight);
    logScroller.scrollTo({ top: logScroller.scrollHeight, behavior: "instant" as ScrollBehavior });
  }
});
logScroller.addEventListener(
  "scroll",
  () => {
    pinnedToBottom = nextPinned({ pinned: pinnedToBottom, scrollTop: logScroller.scrollTop, lastAutoTop: lastAutoScrollTop, scrollHeight: logScroller.scrollHeight, clientHeight: logScroller.clientHeight });
  },
  { passive: true }
);

/** Shows the greeting while a started session has no message yet, and hides it for good once there is one. */
function updateWelcome(): void {
  const idle = !taskInput.disabled && !eventLog.querySelector(".log-task, .log-text, .tool-card");
  welcome.hidden = !idle;
  logScroller.classList.toggle("chat-empty", idle);
  if (!idle) return;
  const root = requireActiveTab().workspaceRoot;
  welcomeDetail.textContent = root ? `Working in ${root.split(/[\\/]/).filter(Boolean).pop() ?? root}` : "No folder chosen. Just chat, or choose a folder to work on files.";
}

function clearThinkingLine(): void {
  thinkingLineEl?.remove();
  thinkingLineEl = null;
}

function logLine(text: string, className: string): HTMLElement {
  emptyState.hidden = true;
  const line = document.createElement("div");
  line.className = className;
  line.textContent = text;
  eventLog.appendChild(line);
  scrollEventLogToBottom();
  return line;
}

/** Renders an assistant message's complete text as real markdown
 * (headers, bold/italic, inline code, fenced code blocks with a copy
 * button, lists, links) into `container`, replacing whatever plain text
 * is already there. Links never navigate the window directly — routed
 * through window.agent.openExternal, same as every other external link
 * in this renderer (freellmapiPanel.ts's own signup-link handler). */
function renderAssistantMarkdown(container: HTMLElement, text: string): void {
  container.replaceChildren(
    renderMarkdown(text, {
      onLinkClick: (url) => {
        window.agent.openExternal(url);
      },
    })
  );
}

/** Draws the streaming reply as markdown while it arrives (at most about 20 times a second), so headings, lists, tables and code blocks appear formatted at once instead of as raw text that changes shape at the end. */
const streamRenderer = createStreamRenderer({
  draw: (text) => {
    if (!streamingTextEl) return;
    renderAssistantMarkdown(streamingTextEl, text);
    scrollEventLogToBottom();
  },
});

function toolCard(call: ToolCall): HTMLElement {
  emptyState.hidden = true;
  const card = document.createElement("div");
  card.className = "tool-card pending";
  const header = document.createElement("div");
  header.className = "tool-card-header";
  const dot = document.createElement("span");
  dot.className = "pulse-dot";
  header.appendChild(dot);
  // The model's own task list reads better as a checklist than as JSON.
  const todoList = call.name === "update_todos" ? renderTodoList(call.arguments.todos) : null;
  const title = document.createElement("span");
  title.className = "tool-card-title";
  title.textContent = todoList ? "Task list" : summarizeToolCall(call.name, call.arguments, false);
  title.title = `${call.name}(${JSON.stringify(call.arguments)})`; // the full call, on hover
  header.appendChild(title);
  card.appendChild(header);
  if (todoList) card.appendChild(todoList);
  eventLog.appendChild(card);
  scrollEventLogToBottom();
  toolCards.set(call.id, card);
  return card;
}

/**
 * Renders a task's proposed first move (see planFirst) as a card: either
 * the list of tool calls it wants to make (name + arguments, same format
 * toolCard uses so it reads consistently with the rest of the log) or the
 * plain text it would have answered with directly — followed by an
 * Approve/Reject prompt reusing the exact same visual language as a
 * per-edit permission.request prompt, since both are "review before it
 * happens" moments.
 */
function renderPlanProposal(plan: ProposedPlan): HTMLElement {
  const card = document.createElement("div");
  card.className = "plan-card";

  const header = document.createElement("div");
  header.className = "plan-card-header";
  header.textContent = "Proposed plan";
  card.appendChild(header);

  if (plan.kind === "tool_calls") {
    if (plan.content) {
      const intro = document.createElement("div");
      intro.className = "log-text";
      intro.textContent = plan.content;
      card.appendChild(intro);
    }
    for (const call of plan.toolCalls) {
      const line = document.createElement("div");
      line.className = "plan-call";
      line.textContent = `${call.name}(${JSON.stringify(call.arguments)})`;
      card.appendChild(line);
    }
  } else {
    const text = document.createElement("div");
    text.className = "log-text";
    text.textContent = plan.content;
    card.appendChild(text);
  }

  return card;
}

function renderEvent(event: AgentEvent): void {
  // Anything but a status line, a speed reading or a usage count means the model has answered.
  if (event.type !== "status" && event.type !== "perf" && event.type !== "usage") clearThinkingLine();
  switch (event.type) {
    case "status":
      if (/^Turn \d+: thinking\.\.\.$/.test(event.message)) {
        streamRenderer.cancel();
        streamingRaw = "";
        streamingTextEl = null;
        streamingToolCards.length = 0;
        toolCallsSeenThisTurn = 0;
        // A fresh turn hasn't reported its own speed/context reading
        // yet — showing the PREVIOUS turn's stale numbers here would
        // misrepresent what's actually happening right now.
        perfBadge.hidden = true;
        clearThinkingLine();
        thinkingLineEl = logLine("Thinking…", "log-status log-thinking");
        break;
      }
      logLine(event.message, event.message.startsWith("Warning:") ? "log-status log-warning" : "log-status");
      break;
    case "background": {
      const badge = formatBackgroundBadge(event.running);
      backgroundBadge.hidden = badge === null;
      backgroundBadge.textContent = badge?.text ?? "";
      backgroundBadge.title = badge?.title ?? "";
      break;
    }
    case "perf":
      perfBadge.textContent = formatPerfBadge(event.tokensPerSecond, event.contextUsedTokens, event.contextSizeTokens);
      perfBadge.hidden = false;
      break;
    case "text.delta": {
      if (!streamingTextEl) {
        emptyState.hidden = true;
        streamingTextEl = document.createElement("div");
        streamingTextEl.className = "log-text";
        eventLog.appendChild(streamingTextEl);
        streamingRaw = "";
      }
      streamingRaw += event.text;
      streamRenderer.update(streamingRaw);
      break;
    }
    case "tool_call.start": {
      emptyState.hidden = true;
      const card = document.createElement("div");
      card.className = "tool-card pending building";
      const header = document.createElement("div");
      header.className = "tool-card-header";
      const dot = document.createElement("span");
      dot.className = "pulse-dot";
      header.appendChild(dot);
      header.appendChild(document.createTextNode(`${event.name}(`));
      const argsSpan = document.createElement("span");
      argsSpan.className = "tool-card-building-args";
      header.appendChild(argsSpan);
      header.appendChild(document.createTextNode(")"));
      card.appendChild(header);
      eventLog.appendChild(card);
      streamingToolCards[event.index] = card;
      scrollEventLogToBottom();
      break;
    }
    case "tool_call.delta": {
      const card = streamingToolCards[event.index];
      const argsSpan = card?.querySelector(".tool-card-building-args");
      if (argsSpan) argsSpan.textContent += event.argumentsDelta;
      break;
    }
    case "stream.reset": {
      streamRenderer.cancel();
      streamingRaw = "";
      if (streamingTextEl) {
        streamingTextEl.remove();
        streamingTextEl = null;
      }
      for (const card of streamingToolCards) card?.remove();
      streamingToolCards.length = 0;
      toolCallsSeenThisTurn = 0;
      break;
    }
    case "tool.start":
      // A call that asked for approval, or showed a diff, already has its
      // card. A second one would leave the first looking pending forever.
      if (!toolCards.has(event.call.id)) toolCard(event.call);
      break;
    case "tool.result": {
      const card = toolCards.get(event.call.id) ?? toolCard(event.call);
      card.classList.remove("pending");
      card.classList.add(event.result.ok ? "resolved-ok" : "resolved-error");
      const title = card.querySelector(".tool-card-title");
      if (title && event.call.name !== "update_todos") title.textContent = summarizeToolCall(event.call.name, event.call.arguments, true);
      // A success needs no line of its own: the dot turns solid. Only a failure explains itself.
      if (!event.result.ok) {
        const result = document.createElement("div");
        result.className = "tool-card-error";
        result.textContent = `error: ${event.result.error ?? "unknown"}`;
        card.appendChild(result);
      }
      scrollEventLogToBottom();
      break;
    }
    case "permission.request":
      renderPermissionRequest(event);
      break;
    case "checkpoint.created":
      logLine("[checkpoint] Saved — this task can now be reverted.", "log-status");
      revertCheckpointBtn.hidden = false;
      setViewChangesButtonVisible(true);
      break;
    case "usage":
      updateUsageBadge(event);
      break;
    case "plan.proposed":
      showProposedPlan(event);
      break;
    case "text":
      // The streaming case already built up the complete text as plain
      // text via text.delta (one DOM node, string-appended) — now that
      // it's complete, do the one real markdown parse-and-render pass,
      // replacing the plain text with real DOM nodes. The non-streaming
      // fallback (no deltas ever arrived) renders markdown directly
      // into a fresh line instead of calling logLine, which would have
      // set plain .textContent.
      if (streamingTextEl) {
        streamRenderer.cancel();
        renderAssistantMarkdown(streamingTextEl, streamingRaw || event.text);
        streamingTextEl = null;
        streamingRaw = "";
        scrollEventLogToBottom();
      } else {
        emptyState.hidden = true;
        const line = document.createElement("div");
        line.className = "log-text";
        eventLog.appendChild(line);
        renderAssistantMarkdown(line, event.text);
        scrollEventLogToBottom();
      }
      break;
    case "task.sent":
      // Renderer-only synthetic event — see its own doc comment in
      // types.ts. In practice only ever reached via replay
      // (clearAndReplayEventLog): the live path already writes this exact
      // line itself at send time (runTaskBtn's handler), so this case
      // exists purely so switching away from a tab mid-task and back
      // reproduces the same line.
      logLine(event.task, "log-task");
      break;
    case "error":
      logLine(`✗ ${event.message}`, "log-error");
      break;
    case "done":
      logLine(formatDoneLine(event.success, event.summary), event.success ? "log-done" : "log-error");
      runTaskBtn.disabled = false;
      setRunningComposerState(false);
      perfBadge.hidden = true;
      break;
  }
}

/** Shows what the agent wants to do and, when it needs an answer, the approve and deny buttons. */
function renderPermissionRequest(event: Extract<AgentEvent, { type: "permission.request" }>): void {
  // permission.request fires exactly once per registered-tool call, in
  // the same order as the turn's toolCalls — unlike tool.start, which
  // never fires at all for a DENY or a rejected ASK. Using THIS event
  // as the "this call's building card is now decided" signal (final
  // review I3) correctly retires it in every case: DENY, ASK-rejected,
  // or proceeding to tool.start — instead of a tool.start-only count
  // that silently misaligns position whenever an earlier call never
  // reached tool.start at all.
  // A helper's request is not one of this turn's own calls, so it must not retire one of their cards.
  if (!event.helper) {
    const building = streamingToolCards[toolCallsSeenThisTurn];
    toolCallsSeenThisTurn++;
    if (building) building.remove();
  }
  const hasDiff = !!event.diff && event.diff.length > 0;
  if (event.decision !== "ASK" && !hasDiff) {
    // The task list changes nothing, so a permission line for it is only noise.
    // An allowed call needs no line: its card shows it ran. A refusal does.
    if (event.decision !== "ALLOW") logLine(`[permission] ${event.call.name} -> ${event.decision}`, "log-status");
    return;
  }
  const card = toolCards.get(event.call.id) ?? toolCard(event.call);
  if (hasDiff) card.appendChild(renderDiff(event.diff!, event.decision !== "ASK"));
  if (event.decision !== "ASK") {
    // Not asking (ALLOW/DENY), but still had a diff worth showing — no
    // approve/deny buttons needed, just the diff plus the same status
    // line the no-diff path above already logs for every other call.
    if (event.decision !== "ALLOW") {
      const status = document.createElement("div");
      status.className = "log-status";
      status.textContent = `[permission] ${event.call.name} -> ${event.decision}`;
      card.appendChild(status);
    }
    scrollEventLogToBottom();
    return;
  }
  // What the person approves must be readable in full. The card title is a short
  // summary that cuts long text and joins lines, so the whole call is shown here.
  const skillText = describeSkillApproval(event.call.name, event.call.arguments);
  if (skillText) {
    // A project's instructions or skill: say what is being asked in plain words, then show the file itself.
    const intro = document.createElement("div");
    intro.className = "tool-card-intro";
    intro.textContent = skillText.intro;
    card.appendChild(intro);
    for (const line of skillText.details) {
      const detail = document.createElement("div");
      detail.className = "tool-card-detail";
      detail.textContent = line;
      card.appendChild(detail);
    }
  }
  const fullCall = document.createElement("pre");
  fullCall.className = "tool-card-full";
  fullCall.textContent = skillText ? skillText.body : fullCallText(event.call.name, event.call.arguments);
  card.appendChild(fullCall);
  if (skillText) {
    // The plain card is a summary. The whole call, field by field, stays one click away.
    const raw = document.createElement("details");
    raw.className = "tool-card-raw";
    const rawSummary = document.createElement("summary");
    rawSummary.textContent = "Show the whole call";
    const rawText = document.createElement("pre");
    rawText.className = "tool-card-full";
    rawText.textContent = fullCallText(event.call.name, event.call.arguments);
    raw.append(rawSummary, rawText);
    card.appendChild(raw);
  }
  if (containsHiddenCharacters(JSON.stringify(event.call.arguments) + event.call.name)) {
    const warning = document.createElement("div");
    warning.className = "tool-card-warning";
    warning.textContent = "This call contains invisible or direction-changing characters. They are shown above as \\uXXXX codes. Check them before you approve.";
    card.appendChild(warning);
  }
  const prompt = document.createElement("div");
  prompt.className = "permission-prompt";
  const approve = document.createElement("button");
  approve.className = "approve-btn";
  approve.textContent = skillText ? skillText.approveLabel : "Approve";
  const deny = document.createElement("button");
  deny.className = "deny-btn";
  deny.textContent = skillText ? skillText.denyLabel : "Deny";
  if (skillText) prompt.dataset.question = skillText.question;
  // Offered only when the agent says this exact command may be remembered for the workspace.
  const always = event.canRemember ? document.createElement("button") : null;
  if (always) {
    always.className = "remember-btn";
    always.textContent = "Always allow";
    always.title = "Approve now, and run this exact command in this workspace without asking again. Remove it later in Settings.";
  }
  const respond = (approved: boolean, remember = false) => {
    approve.disabled = true;
    deny.disabled = true;
    if (always) always.disabled = true;
    prompt.classList.add("permission-resolved");
    // Only meaningful for an edit_file approval. DIFF_LINE_CAP can mean
    // renderDiff never rendered a checkbox at all for a hunk past the
    // truncation point — that hunk must still count as approved on a
    // plain Approve click, or a long diff would silently have its tail
    // reverted to the old content even though every VISIBLE checkbox
    // was checked. So: every real hunk id in the diff (not just the
    // rendered ones) is approved unless it has a checkbox that's
    // present and unchecked. Undefined for a deny (never read) and
    // harmless-but-unused for a call with no diff at all (the two sets
    // below are both empty, so the filter below is a no-op).
    let approvedHunkIds: number[] | undefined;
    if (approved) {
      const allHunkIds = hasDiff ? groupDiffIntoSegments(event.diff!).flatMap((s) => (s.kind === "hunk" ? [s.id] : [])) : [];
      const renderedIds = new Set(Array.from(card.querySelectorAll<HTMLInputElement>(".diff-hunk-toggle input")).map((el) => Number(el.dataset.hunkId)));
      const checkedIds = new Set(Array.from(card.querySelectorAll<HTMLInputElement>(".diff-hunk-toggle input:checked")).map((el) => Number(el.dataset.hunkId)));
      approvedHunkIds = allHunkIds.filter((id) => !renderedIds.has(id) || checkedIds.has(id));
    }
    const tab = activeTab(tabRegistry);
    if (tab?.sessionId) void window.agent.respondPermission(tab.sessionId, event.call.id, approved, approvedHunkIds, remember);
  };
  approve.addEventListener("click", () => respond(true));
  deny.addEventListener("click", () => respond(false));
  prompt.appendChild(approve);
  if (always) {
    always.addEventListener("click", () => respond(true, true));
    prompt.appendChild(always);
  }
  prompt.appendChild(deny);
  card.appendChild(prompt);
  scrollEventLogToBottom();
}

/** Adds one reply's token use and cost to the session total shown in the badge. */
function updateUsageBadge(event: Extract<AgentEvent, { type: "usage" }>): void {
  // Only ever fires for an Anthropic-backed session (the only provider
  // that reports real token counts today — see ChatResponse.usage) —
  // the badge simply never appears for embedded/custom-server sessions,
  // no explicit provider-kind check needed here.
  sessionUsage.inputTokens += event.inputTokens;
  sessionUsage.outputTokens += event.outputTokens;
  // Priced THIS event alone, at THIS event's own model, then added onto
  // the running dollar total — never recomputed from the lifetime token
  // totals against a single rate. A session that switches Anthropic
  // models partway through (Edit settings…) still prices every turn
  // correctly this way, since each usage event already carries the
  // model that was actually active for it.
  const eventCost = estimateCostUsd(event.model, event.inputTokens, event.outputTokens);
  if (eventCost === null) {
    sessionUsage.hasUnknownPricedUsage = true;
  } else {
    sessionUsage.knownCostUsd += eventCost;
  }
  const tokenText = `${formatTokenCount(sessionUsage.inputTokens)} in / ${formatTokenCount(sessionUsage.outputTokens)} out`;
  usageBadge.textContent = sessionUsage.hasUnknownPricedUsage ? tokenText : `~$${sessionUsage.knownCostUsd.toFixed(3)} (${tokenText})`;
  usageBadge.hidden = false;
}

/** Shows the agent's plan and its approve and reject buttons. */
function showProposedPlan(event: Extract<AgentEvent, { type: "plan.proposed" }>): void {
  emptyState.hidden = true;
  const card = renderPlanProposal(event.plan);
  const prompt = document.createElement("div");
  prompt.className = "permission-prompt";
  const approve = document.createElement("button");
  approve.className = "approve-btn";
  approve.textContent = "Approve";
  const reject = document.createElement("button");
  reject.className = "deny-btn";
  reject.textContent = "Reject";
  const respond = (approved: boolean) => {
    approve.disabled = true;
    reject.disabled = true;
    prompt.classList.add("permission-resolved");
    const tab = activeTab(tabRegistry);
    if (tab?.sessionId) void window.agent.respondPlan(tab.sessionId, approved);
  };
  approve.addEventListener("click", () => respond(true));
  reject.addEventListener("click", () => respond(false));
  prompt.appendChild(approve);
  prompt.appendChild(reject);
  card.appendChild(prompt);
  eventLog.appendChild(card);
  scrollEventLogToBottom();
}

window.agent.onEvent((incomingSessionId, event) => {
  routeEvent(tabRegistry, incomingSessionId, event);
  const tab = findTabForSession(tabRegistry, incomingSessionId);
  if (!tab) return; // a session with no open tab at all — same silent-discard as before this task
  const isActive = tab.tabId === tabRegistry.activeTabId;
  if (isActive) {
    renderEvent(event);
  }
  // Re-render the strip on every event regardless of which tab it belongs
  // to, so a backgrounded tab's dot (waiting-approval, done, error) updates
  // live without needing to switch to it first. A streamed delta never
  // changes a tab's dot state (it's already "running" throughout, same as
  // before streaming existed) — re-rendering the whole strip per token
  // would be pure overhead on exactly the path this feature exists to
  // speed up.
  if (!isEphemeralStreamEvent(event)) renderTabStrip();

  // A follow-up queued while this task was running (see queueFollowup) goes
  // out now, automatically — but only while the user is still looking at
  // this tab: sending it for a BACKGROUNDED tab would mean the next thing
  // to appear in the shared event log belongs to a session the user isn't
  // even viewing. Not active -> folded into draftTask instead, so it's just
  // sitting in the composer, unsent, the next time this tab is switched to
  // (syncFormFromTab already restores draftTask into taskInput on switch —
  // nothing further needed there).
  if (event.type === "done" && tab.queuedFollowup !== null) {
    const queued = tab.queuedFollowup;
    tab.queuedFollowup = null;
    if (isActive) {
      taskInput.value = queued;
      runTaskBtn.click();
    } else {
      tab.draftTask = queued;
    }
  }
});

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
  return `${(bytes / 1024 ** 2).toFixed(0)}MB`;
}

let progressLastTime = 0;
let progressLastBytes = 0;
let downloadInProgress = false;
/** Which tab's beginSession call claimed the in-flight model download (null when nothing is downloading). Only that call may clear `downloadInProgress`/the progress row when it finishes — see beginSession's finally. */
let downloadOwnerTabId: string | null = null;

/** When the last progress event came, and what it said, so a stalled download can say so. */
let lastProgressEventAt = 0;
let lastProgressStatus: { downloadedSize: number; totalSize: number } | null = null;
setInterval(() => {
  if (!downloadInProgress || !lastProgressStatus) return;
  if (isStalled(lastProgressEventAt, Date.now())) {
    downloadLabel.textContent = downloadLabelText({ downloaded: formatBytes(lastProgressStatus.downloadedSize), total: formatBytes(lastProgressStatus.totalSize), bytesPerSecond: null, stalled: true });
  }
}, 1000);

window.agent.onDownloadProgress((status) => {
  lastProgressEventAt = Date.now();
  lastProgressStatus = { downloadedSize: status.downloadedSize, totalSize: status.totalSize };
  downloadInProgress = true;
  downloadProgressRow.hidden = false;
  const pct = status.totalSize > 0 ? (status.downloadedSize / status.totalSize) * 100 : 0;
  downloadBarFill.style.width = `${pct.toFixed(1)}%`;

  const now = Date.now();
  let speedText = "";
  if (progressLastTime > 0) {
    const elapsedSec = (now - progressLastTime) / 1000;
    const bytesSince = status.downloadedSize - progressLastBytes;
    if (elapsedSec > 0.15 && bytesSince >= 0) {
      const bytesPerSec = bytesSince / elapsedSec;
      speedText = ` — ${formatBytes(bytesPerSec)}/s`;
    }
  }
  if (Date.now() - progressLastTime > 400) {
    progressLastTime = now;
    progressLastBytes = status.downloadedSize;
  }

  downloadLabel.textContent = downloadLabelText({ downloaded: formatBytes(status.downloadedSize), total: formatBytes(status.totalSize), bytesPerSecond: speedText ? speedText.replace(/^ — /, "").replace(/\/s$/, "") : null, stalled: false });
});

/** Reads the provider config the Model select (plus its dependent fields) currently describes — shared by beginSession and applySessionEdits, which needs it BEFORE deciding whether beginSession's tear-down-and-rebuild path is even safe to take. */
function deriveProviderConfigFromForm(): ProviderConfig {
  if (modelSelect.value in ANTHROPIC_MODELS) return { kind: "anthropic", model: modelSelect.value };
  if (modelSelect.value in OPENAI_MODELS) return { kind: "openai", model: modelSelect.value };
  if (modelSelect.value in GEMINI_MODELS) return { kind: "gemini", model: modelSelect.value };
  if (modelSelect.value === FREELLMAPI_VALUE) return { kind: "freellmapi" };
  if (modelSelect.value === CUSTOM_SERVER_VALUE) {
    return { kind: "openai-compatible", baseUrl: baseUrlInput.value.trim(), model: externalModelInput.value.trim() };
  }
  if (modelSelect.value === CUSTOM_EMBEDDED_VALUE) {
    return { kind: "embedded", size: customEmbeddedUriInput.value.trim() };
  }
  return { kind: "embedded", size: modelSelect.value };
}

/**
 * The exact inverse of syncFormFromTab: copies the setup form's current
 * selection into the ACTIVE tab, so `provider`/`mode`/`planFirst` never drift
 * away from what the form actually shows. Wired to every control those three
 * fields are restored from (model select, the two custom-server subfields,
 * mode select, plan-first checkbox) — miss one and switching away from that
 * tab and back silently reverts the user's choice, since syncFormFromTab
 * repaints the form from these fields alone.
 */
function captureFormIntoTab(): void {
  const tab = requireActiveTab();
  tab.provider = deriveProviderConfigFromForm();
  tab.mode = modeSelect.value as PermissionMode;
  tab.planFirst = planFirstCheckbox.checked;
}

/**
 * The provider config each session id was actually started with, remembered
 * for as long as this renderer lives. A LiveSessionSnapshot carries the
 * conversation (messages/events/title) but NOT the provider it's running on,
 * so reopening a still-live session whose tab was closed (see resumeSession)
 * has no other way to show the right model badge — or to give applySessionEdits
 * a truthful `activeProvider` to compare an edited form against. Every live
 * session was necessarily started by beginSession in this same renderer, so
 * this always has an entry for one; the only miss is a renderer reload with
 * the main process still holding the session, which falls back to leaving the
 * tab's provider fields at their defaults and activeProvider null (the safe
 * direction: applySessionEdits refuses to touch a session with no known
 * provider rather than guessing and restarting it under the wrong one).
 */
const startedSessionConfigs = new Map<string, { provider: ProviderConfig; mode: PermissionMode; planFirst: boolean }>();

/** Converts a persisted, apiKey-free provider config back into a real ProviderConfig for resumeSession — null if the persisted shape is missing a field its own kind requires (a record saved before this existed, or any other unexpected shape), so the caller can fall back to the tab's current default rather than guessing wrong (correctness audit: session High #1). */
function providerConfigFromPersisted(persisted: PersistedProviderConfig | null): ProviderConfig | null {
  if (!persisted) return null;
  switch (persisted.kind) {
    case "openai-compatible":
      return typeof persisted.baseUrl === "string" && typeof persisted.model === "string"
        ? { kind: "openai-compatible", baseUrl: persisted.baseUrl, model: persisted.model }
        : null;
    case "embedded":
      return typeof persisted.size === "string" ? { kind: "embedded", size: persisted.size } : null;
    case "anthropic":
    case "openai":
    case "gemini":
      return { kind: persisted.kind, model: persisted.model };
    case "freellmapi":
      return { kind: "freellmapi" };
    default:
      return null;
  }
}

/** True only while `tab` is the one the shared DOM is currently painting. Every DOM write in beginSession that happens AFTER an await has to ask this first: the user is free to switch tabs while an embedded model spends 30s loading, and painting "Session started"/an unlocked composer/a collapsed setup form into whatever tab they switched to is exactly the leak this guards. The tab's OWN fields (sessionId, activeProvider, …) are still updated unconditionally, so switching back to it later renders the right state through the normal syncFormFromTab/clearAndReplayEventLog path. */
function isActiveTab(tab: TabState): boolean {
  return tab.tabId === tabRegistry.activeTabId;
}

/** Paints the status-bar model badge for a provider — shared by beginSession's success path and clearAndReplayEventLog's tab-switch repaint so the two can't drift. */
function renderActiveModelBadge(provider: ProviderConfig): void {
  const modelText =
    provider.kind === "embedded"
      ? (provider.size in EMBEDDED_MODELS ? describeEmbeddedModel(provider.size as EmbeddedModelId) : provider.size)
      : provider.kind === "anthropic"
        ? (() => {
            const modelId = provider.model ?? DEFAULT_ANTHROPIC_MODEL;
            return `${ANTHROPIC_MODELS[modelId]?.name ?? modelId} (Anthropic API)`;
          })()
        : provider.kind === "openai"
          ? (() => {
              const modelId = provider.model ?? DEFAULT_OPENAI_MODEL;
              return `${OPENAI_MODELS[modelId]?.name ?? modelId} (OpenAI API)`;
            })()
          : provider.kind === "gemini"
            ? (() => {
                const modelId = provider.model ?? DEFAULT_GEMINI_MODEL;
                return `${GEMINI_MODELS[modelId]?.name ?? modelId} (Gemini API)`;
              })()
            : provider.kind === "freellmapi"
              ? "Free-tier router (34 providers)"
              : `${provider.model} (${provider.baseUrl})`;
  const gpuText = provider.kind === "embedded" && hardwareInfo?.gpu ? ` · ${hardwareInfo.gpu} GPU` : "";
  // Provider identity color, at a glance, alongside the always-present text
  // label — kept as a lookup rather than a growing ternary chain so a future
  // provider kind is one new entry, not a restructured expression.
  const providerDotClass: Record<ProviderConfig["kind"], string> = {
    embedded: "signal-dot-embedded",
    anthropic: "signal-dot-anthropic",
    "openai-compatible": "signal-dot-custom",
    openai: "signal-dot-openai",
    gemini: "signal-dot-gemini",
    freellmapi: "signal-dot-freellmapi",
  };
  activeModelBadge.innerHTML = "";
  const dot = document.createElement("span");
  dot.className = `signal-dot ${providerDotClass[provider.kind]}`;
  activeModelBadge.appendChild(dot);
  activeModelBadge.appendChild(document.createTextNode(`${modelText}${gpuText}`));
  activeModelBadge.hidden = false;
}

/**
 * Starts (or resumes) a session for ONE specific tab, passed in explicitly
 * rather than re-derived from `requireActiveTab()` inside. That parameter is
 * load-bearing: applySessionEdits awaits getLiveSession and cancelSession
 * before calling this, and a tab switch during those awaits used to hand the
 * edited session's identity to whichever tab happened to be active by then.
 */
async function beginSession(tab: TabState, resume?: ResumePayload): Promise<void> {
  // The form only describes the ACTIVE tab, so it's only read when that's the
  // tab being started; a background start (applySessionEdits after a switch)
  // uses the config already captured onto the tab itself.
  if (isActiveTab(tab)) {
    captureFormIntoTab();
    setStartError("");
  }

  const provider = tab.provider;

  // workspaceRoot omitted entirely when none was picked — startSession defaults
  // it to the home directory and hands back whichever path it actually used.
  const config: SessionConfig = {
    ...(tab.workspaceRoot ? { workspaceRoot: tab.workspaceRoot } : {}),
    provider,
    mode: tab.mode,
    planFirst: tab.planFirst,
  };

  if (isActiveTab(tab)) {
    startSessionBtn.disabled = true;
    startSessionBtn.textContent = "Starting…";
  }

  // Whether THIS call is the one that owns whatever model download ends up in
  // flight. Only the owner may clear the shared download flag/progress row in
  // the finally below — a second tab starting an Anthropic session while the
  // first is still downloading an embedded model used to clear both, hiding a
  // live progress bar and dropping the concurrency guard mid-download.
  let ownsDownload = false;
  if (provider.kind === "embedded") {
    const cached = await window.agent.listCachedModels();
    if (!cached[provider.size]) {
      if (downloadInProgress) {
        if (isActiveTab(tab)) {
          setStartError("Another tab is already downloading a model — wait for it to finish before starting a session that needs a download.");
          startSessionBtn.disabled = false;
          startSessionBtn.textContent = "Start session";
        }
        return;
      }
      // Claimed here rather than waiting for the first onDownloadProgress
      // tick, so a second tab racing into this same check can't slip past the
      // guard in the window before the download actually starts reporting.
      ownsDownload = true;
      downloadInProgress = true;
      downloadOwnerTabId = tab.tabId;
    }
  }
  try {
    const result = await window.agent.startSession(config, resume);
    tab.sessionId = result.sessionId;
    tab.running = false;
    if (!tab.workspaceRoot) {
      tab.workspaceRoot = result.workspaceRoot;
      if (isActiveTab(tab)) {
        setWorkspaceText(`${result.workspaceRoot} (default — no folder chosen)`);
        setAboutWorkspaceText(result.workspaceRoot);
      }
    }
    tab.editingSession = false;
    tab.activeProvider = provider;
    startedSessionConfigs.set(result.sessionId, { provider, mode: tab.mode, planFirst: tab.planFirst });
    if (isActiveTab(tab)) {
      taskInput.disabled = false;
      attachFileBtn.disabled = false;
      runTaskBtn.disabled = false;
      setRunningComposerState(false);
      logLine(
        resume ? `Resumed session (${provider.kind}, mode=${config.mode})` : `Session started (${provider.kind}, mode=${config.mode})`,
        "log-status"
      );
      // The example-task chips were only ever refreshed when switching tabs, so a
      // brand-new session never showed them. They show for a new session of a
      // machine that has not sent a task yet, and hide for good after the first.
      updateExamplePromptsVisibility(true);
      updateWelcome();
      // All setup controls lock here, not just Start — see setSetupControlsDisabled.
      setSetupControlsDisabled(true);
      editSettingsBtn.textContent = "Edit settings…";
      editSettingsBtn.hidden = false;
      // Final-review finding I3: a fresh session genuinely has no
      // checkpoint yet (hidden, until the checkpoint.created event
      // handler below shows it for real) — but a RESUMED session can
      // already have one restored (see session High #2 / final-review
      // C3), and hiding it unconditionally here left it invisible until
      // a later tab-switch happened to replay the old task's
      // checkpoint.created event from history. result.checkpointHash is
      // the real, post-restore answer.
      revertCheckpointBtn.hidden = result.checkpointHash === null;
      setViewChangesButtonVisible(result.checkpointHash !== null);
      // Chat-first once a session is running: the setup form collapses out of
      // the way, and Edit settings… brings it back (see editSettingsBtn's
      // handler for the reverse, and resetToSetup for the full teardown).
      setupSection.hidden = true;
      renderActiveModelBadge(provider);
      updatePreSendCostEstimate();
    }
    // Cheap and correct for a backgrounded tab too — the strip is always
    // redrawn wholesale from tabRegistry, so this just flips this tab's dot
    // off "unconfigured" now that it genuinely has a session.
    renderTabStrip();
    await refreshSessionList(sessionSearchInput.value.trim());
  } catch (err: any) {
    // A failed edit-apply already cancelled the live session before getting
    // here (see applySessionEdits) — there's nothing left to edit, so this
    // falls back to a normal "start fresh" state rather than staying in
    // edit mode pointed at a session that no longer exists.
    tab.editingSession = false;
    if (isActiveTab(tab)) {
      // A cancelled download surfaces here as a rejected startSession() call —
      // main.ts's agent:start-session handler already turns that specific
      // case into the plain "Download cancelled." message before it ever
      // reaches the renderer, so this can just show whatever it received.
      const failure = startFailureMessage(ipcErrorText(err));
      setStartError(failure.text, failure.isNote);
      startSessionBtn.disabled = false;
      startSessionBtn.textContent = "Start session";
      editSettingsBtn.hidden = true;
    }
    renderTabStrip();
  } finally {
    // `downloadOwnerTabId === null` covers stray progress nobody claimed
    // (nothing else would ever hide the row in that case); an owned download
    // is only ever cleared by its own owner.
    if (ownsDownload || downloadOwnerTabId === null) {
      downloadProgressRow.hidden = true;
      progressLastTime = 0;
      downloadInProgress = false;
      downloadOwnerTabId = null;
    }
  }
}

startSessionBtn.addEventListener("click", () => {
  const tab = requireActiveTab();
  if (tab.editingSession) void applySessionEdits();
  else void beginSession(tab);
});

cancelDownloadBtn.addEventListener("click", () => {
  void window.agent.cancelDownload();
});

revertCheckpointBtn.addEventListener("click", () => {
  const tab = activeTab(tabRegistry);
  if (!tab?.sessionId) return;
  const idToRevert = tab.sessionId;
  // Final-review finding I2: a revert and a new task share the SAME
  // entry.inFlightOperation lock server-side (sessionRegistry.ts) —
  // runTask now throws if a revert is still in flight. Disabling Send for the
  // duration closes the race at the source, on top of the run-task
  // handler's own defensive catch for any case that still slips through
  // (e.g. a request already in flight the instant this click happens).
  runTaskBtn.disabled = true;
  void withBusyLabel(revertCheckpointBtn, "Reverting…", async () => {
    try {
      const result = await window.agent.revertCheckpoint(idToRevert);
      if (result.ok) {
        logLine("[checkpoint] Reverted — the workspace is back to how it was before this task.", "log-done");
        revertCheckpointBtn.hidden = true;
        // Nothing's changed anymore — reverting undid it all.
        resetChangesPanel();
      } else {
        // Same graceful-failure posture as everywhere else in this app: show
        // the real reason (most likely "a task is running") rather than
        // silently doing nothing or throwing.
        logLine(`[checkpoint] Couldn't revert: ${result.error ?? "unknown error"}`, "log-error");
      }
    } finally {
      // Same "nothing past an await paints the shared DOM unless this tab
      // is still the one it's showing" rule used elsewhere in this file
      // (e.g. applySessionEdits) — the user may have switched tabs during
      // the revert.
      if (isActiveTab(tab) && !tab.running) runTaskBtn.disabled = false;
    }
  });
});

function providerConfigsEqual(a: ProviderConfig, b: ProviderConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Applies edited settings to the currently active session. Two cases:
 *
 * 1. Workspace and/or mode only, provider/model unchanged: updated in
 *    place via agent:update-session-settings — the provider is never
 *    touched, so this is instant and carries zero risk.
 * 2. Provider/model changed (including switching between two embedded
 *    models): reads the live session (not loadSession's disk record — a
 *    session with no completed task yet has never been persisted, so
 *    that would silently no-op here), cancels it, then re-runs
 *    beginSession() as a resume, exactly like resumeSession() does when
 *    reopening a session from the sidebar.
 *
 * Switching embedded models here used to be refused outright: starting a
 * second embedded model load shortly after disposing the first crashed
 * the whole Electron process with an uncaught native exception inside
 * llama-addon.node. Root cause was EmbeddedLlamaProvider.dispose() never
 * disposing the Llama instance itself (a distinct native backend object
 * getLlama() returns, separate from and outliving the model/context built
 * on it) — only the model and context were freed, leaking the backend
 * every time. Fixed in embeddedLlama.ts; verified with the exact
 * cancel-then-resume-under-the-same-id sequence this function performs,
 * alternating models, no crash.
 */
async function applySessionEdits(): Promise<void> {
  const tab = activeTab(tabRegistry);
  if (!tab?.sessionId || !tab.activeProvider) return;
  const idBeingEdited = tab.sessionId;
  // Read the form ONCE here, while this tab is still definitely the active
  // one, and store it on the tab — everything below (including beginSession,
  // which runs after two awaits) works from the tab, never from a form that
  // may by then be showing some other tab's settings.
  captureFormIntoTab();
  const newProvider = tab.provider;
  const newMode = tab.mode;
  setStartError("");

  if (providerConfigsEqual(newProvider, tab.activeProvider)) {
    startSessionBtn.disabled = true;
    startSessionBtn.textContent = "Applying…";
    const ok = await window.agent.updateSessionSettings(idBeingEdited, {
      workspaceRoot: tab.workspaceRoot ?? undefined,
      mode: newMode,
      planFirst: tab.planFirst,
    });
    startedSessionConfigs.set(idBeingEdited, { provider: newProvider, mode: newMode, planFirst: tab.planFirst });
    tab.editingSession = false;
    // Same rule as beginSession: nothing past an await paints the shared DOM
    // unless this tab is still the one it's showing.
    if (!ok) {
      if (isActiveTab(tab)) {
        setStartError("Couldn't apply changes — the session may have already ended.");
        startSessionBtn.disabled = false;
        startSessionBtn.textContent = "Edit settings…";
      }
      return;
    }
    if (isActiveTab(tab)) {
      logLine(`Settings updated (mode=${newMode})`, "log-status");
      setSetupControlsDisabled(true);
      startSessionBtn.disabled = true;
      startSessionBtn.textContent = "Starting…"; // matches beginSession's own (pre-existing, unchanged) post-success label
      editSettingsBtn.textContent = "Edit settings…";
      setupSection.hidden = true;
    }
    return;
  }

  try {
    const snapshot = await window.agent.getLiveSession(idBeingEdited);
    if (!snapshot) {
      if (isActiveTab(tab)) setStartError("Couldn't read the current session to apply changes.");
      return;
    }
    // Read BEFORE cancelSession disposes this session — the checkpoint
    // itself is a git commit in the workspace, independent of which
    // provider/model is editing it, so switching provider/model here
    // must not silently drop "Revert this task" the same way an
    // unrelated app-restart resume could (correctness audit: session
    // High #2 — this is the same AgentSession continuing under a new
    // provider, not a resume-after-restart, but the exact same
    // checkpoint-preservation principle applies).
    const checkpointHash = await window.agent.getCheckpoint(idBeingEdited);
    await window.agent.cancelSession(idBeingEdited);
    tab.sessionId = null;
    tab.running = false;
    if (isActiveTab(tab)) {
      taskInput.disabled = true;
      attachFileBtn.disabled = true;
      runTaskBtn.disabled = true;
    }
    await beginSession(tab, {
      sessionId: idBeingEdited,
      initialMessages: snapshot.messages,
      priorEvents: snapshot.events,
      title: snapshot.title,
      createdAt: snapshot.createdAt,
      ownerEmail: snapshot.ownerEmail,
      checkpointHash,
      // Final-review finding C3: the workspace this checkpoint was
      // actually read from (snapshot.workspaceRoot, the live session's
      // CURRENT workspace at the moment getCheckpoint ran above) — if the
      // user also changed the workspace field in this same edit, the new
      // session starts somewhere this hash doesn't belong, and
      // startSession must refuse to restore it rather than risk a revert
      // against the wrong repo.
      checkpointWorkspaceRoot: checkpointHash ? snapshot.workspaceRoot : null,
    });
  } finally {
    tab.editingSession = false;
  }
}

editSettingsBtn.addEventListener("click", () => {
  const tab = requireActiveTab();
  tab.editingSession = !tab.editingSession;
  setSetupControlsDisabled(!tab.editingSession);
  startSessionBtn.disabled = !tab.editingSession;
  startSessionBtn.textContent = tab.editingSession ? "Apply changes" : "Start session";
  editSettingsBtn.textContent = tab.editingSession ? "Cancel edit" : "Edit settings…";
  // Editing brings the collapsed setup form back into view; cancelling
  // (without applying) collapses it again — applying goes through
  // applySessionEdits/beginSession above, which already re-collapse it.
  setupSection.hidden = tab.editingSession ? false : true;
});

function clearEventLog(): void {
  toolCards.clear();
  streamRenderer.cancel();
  streamingRaw = "";
  streamingTextEl = null;
  thinkingLineEl = null;
  pinnedToBottom = true;
  welcome.hidden = true;
  logScroller.classList.remove("chat-empty");
  eventLog.innerHTML = "";
  emptyState.hidden = false;
  eventLog.appendChild(emptyState);
  sessionUsage = { inputTokens: 0, outputTokens: 0, knownCostUsd: 0, hasUnknownPricedUsage: false };
  usageBadge.hidden = true;
  perfBadge.hidden = true;
  backgroundBadge.hidden = true;
}

/** Restores the setup form's fields (workspace text, model/mode selects, plan-first checkbox, and the two custom-server subfields) from a tab's stored selection — the visual half of switching tabs. Does not touch anything session-lifecycle-related (setSetupControlsDisabled, editSettingsBtn, revert/changes buttons) — that's handled by clearAndReplayEventLog below, since those depend on whether the tab has ever had a session, which the event replay determines. */
function syncFormFromTab(tab: TabState): void {
  setWorkspaceText(tab.workspaceRoot ? tab.workspaceRoot : "No workspace selected — optional, you can just chat");
  setAboutWorkspaceText(tab.workspaceRoot ?? "(none selected)");

  // Defense in depth for a tab that already has a running session: show what
  // that session is ACTUALLY running on, not merely whatever the form last
  // captured — so even if some future path forgets to call captureFormIntoTab,
  // "Apply changes" on a running session can never compare a stale form
  // against the real provider and destructively restart it under the wrong
  // one. The exception is a tab mid-edit (Edit settings… open, not yet
  // applied): there the in-progress selection IS the thing to restore.
  const formProvider = tab.activeProvider && !tab.editingSession ? tab.activeProvider : tab.provider;
  if (formProvider.kind === "embedded") {
    if (formProvider.size in EMBEDDED_MODELS) {
      modelSelect.value = formProvider.size;
    } else {
      modelSelect.value = CUSTOM_EMBEDDED_VALUE;
      customEmbeddedUriInput.value = formProvider.size;
    }
  } else if (formProvider.kind === "anthropic") {
    modelSelect.value = formProvider.model ?? DEFAULT_ANTHROPIC_MODEL;
  } else if (formProvider.kind === "openai") {
    modelSelect.value = formProvider.model ?? DEFAULT_OPENAI_MODEL;
  } else if (formProvider.kind === "gemini") {
    modelSelect.value = formProvider.model ?? DEFAULT_GEMINI_MODEL;
  } else if (formProvider.kind === "freellmapi") {
    modelSelect.value = FREELLMAPI_VALUE;
  } else {
    modelSelect.value = CUSTOM_SERVER_VALUE;
    baseUrlInput.value = formProvider.baseUrl;
    externalModelInput.value = formProvider.model;
  }
  updateModelDependentFields();

  modeSelect.value = tab.mode;
  updateModeDescription();
  planFirstCheckbox.checked = tab.planFirst;

  taskInput.value = tab.draftTask;
  renderAttachmentChips();
  updatePreSendCostEstimate();
}

/** Clears the shared event log and re-renders a tab's entire stored `events` history through it — the same reconstruction resumeSession already does when loading a session from disk, just from memory instead. Also restores every other piece of UI state that Step 6's replay-driven renderEvent cases set as a side effect (revert/changes button visibility via checkpoint.created, the usage badge via "usage" events) by virtue of actually replaying those events. Session-lifecycle chrome that ISN'T derivable from events alone (setSetupControlsDisabled, editSettingsBtn's label/visibility, the model badge) is set here directly from the tab's own fields. */
function clearAndReplayEventLog(tab: TabState): void {
  clearEventLog();
  // Reset the checkpoint-derived chrome BEFORE replaying: these are only ever
  // turned on by a checkpoint.created event, so leaving them as the previous
  // tab left them showed a Revert/View-changes button (and, worse, another
  // tab's open file-diff panel) over a tab that has no checkpoint at all. The
  // replay below re-shows them if and only if THIS tab earned them.
  revertCheckpointBtn.hidden = true;
  resetChangesPanel();
  for (const event of tab.events) renderEvent(event);
  pinnedToBottom = true;
  scrollEventLogToBottom();

  const hasSession = tab.sessionId !== null;
  updateExamplePromptsVisibility(hasSession);
  setSetupControlsDisabled(hasSession);
  setupSection.hidden = hasSession && !tab.editingSession;
  editSettingsBtn.hidden = !hasSession;
  editSettingsBtn.textContent = tab.editingSession ? "Cancel edit" : "Edit settings…";
  startSessionBtn.disabled = tab.editingSession ? false : hasSession;
  startSessionBtn.textContent = tab.editingSession ? "Apply changes" : hasSession ? "Starting…" : "Start session";
  taskInput.disabled = !hasSession;
  updateWelcome();
  attachFileBtn.disabled = !hasSession;
  // Only gated on having a session at all — a backgrounded tab whose task is
  // still in flight does NOT need Run disabled the way it used to: clicking
  // it while tab.running queues a follow-up (see queueFollowup) instead of
  // firing a second concurrent runTask, so switching back to a running tab
  // and clicking it is safe. The replayed `done` event above may well have
  // left the button in either state (renderEvent's done case runs during
  // replay too), which is exactly why this authoritative assignment comes
  // after the replay.
  runTaskBtn.disabled = !hasSession;
  setRunningComposerState(tab.running);

  if (hasSession && tab.activeProvider) renderActiveModelBadge(tab.activeProvider);
  else activeModelBadge.hidden = true;
}

/** Rebuilds the whole tab strip from tabRegistry — called after any open/close/focus/title/dot-state change. Built via createElement/textContent, never innerHTML: a tab's title comes from a resumed session's saved title, which — like every other user/session-derived string in this file (see renderMcpServerRow's own doc comment) — must never be parsed as HTML. */
function renderTabStrip(): void {
  tabStripList.innerHTML = "";
  for (const tabId of tabRegistry.order) {
    const tab = tabRegistry.tabs.get(tabId)!;
    // The wrapper holds two sibling controls: the tab and its close button. A button nested inside a
    // tab is not allowed (a screen reader cannot reach both), so the wrapper has no role of its own.
    const wrapper = document.createElement("div");
    wrapper.className = "tab-strip-item" + (tabId === tabRegistry.activeTabId ? " active" : "");
    wrapper.setAttribute("role", "presentation");
    const item = document.createElement("div");
    item.className = "tab-strip-item-tab";
    item.setAttribute("role", "tab");
    item.tabIndex = 0;
    item.setAttribute("aria-selected", tabId === tabRegistry.activeTabId ? "true" : "false");

    const dot = document.createElement("span");
    dot.className = `tab-strip-item-dot tab-strip-item-dot-${tabDotState(tab)}`;
    dot.textContent = DOT_GLYPH[tabDotState(tab)];
    dot.setAttribute("aria-label", DOT_LABEL[tabDotState(tab)]);
    item.appendChild(dot);

    const title = document.createElement("span");
    title.className = "tab-strip-item-title";
    title.textContent = tab.title ?? "New session";
    item.appendChild(title);

    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-strip-item-close";
    close.textContent = "×";
    // The mouse target for closing. A tab list may hold only tabs, so keyboard and screen reader users
    // close a tab with the Delete key on the tab itself (see aria-keyshortcuts below).
    close.setAttribute("aria-hidden", "true");
    close.tabIndex = -1;
    item.setAttribute("aria-keyshortcuts", "Delete");
    item.setAttribute("aria-label", `${tab.title ?? "New session"}. Press Delete to close.`);
    const closeThisTab = (viaKeyboard = false): void => {
      closeTab(tabRegistry, tabId);
      renderTabStrip();
      // Closing a tab always frees a slot, so any "cap reached" message from
      // a moment ago no longer applies — pairs with the same reset on a
      // successful tabStripNew open.
      tabStripCapMessage.hidden = true;
      const stillActive = activeTab(tabRegistry);
      if (stillActive) {
        syncFormFromTab(stillActive);
        clearAndReplayEventLog(stillActive);
      } else {
        // Every tab closed — Global Constraints guarantees this doesn't
        // happen from user action alone (closing the app's only tab is
        // still allowed, same as it is today via the sidebar's delete
        // button through resetToSetup), so immediately open a fresh one
        // rather than leaving the shared DOM pointed at nothing.
        const fresh = openNewTab(tabRegistry)!;
        renderTabStrip();
        syncFormFromTab(fresh);
        clearAndReplayEventLog(fresh);
      }
      // The closed/now-focused tab's session may have changed which sidebar
      // entries count as "open in a tab" (.open-in-tab) or "active"
      // (.active) — repaint those markers now rather than leaving them
      // stale until some unrelated refresh happens to fire.
      void refreshSessionList(sessionSearchInput.value.trim());
      // Closing with the keyboard must not drop focus: put it on the tab that is now open.
      if (viaKeyboard) tabStripList.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    };
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      closeThisTab();
    });
    wrapper.appendChild(item);
    wrapper.appendChild(close);

    item.addEventListener("click", () => switchToTab(tabId));
    item.addEventListener("keydown", (e) => {
      if (e.target !== item) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        switchToTab(tabId);
      } else if (e.key === "Delete") {
        e.preventDefault();
        closeThisTab(true);
      }
    });
    tabStripList.appendChild(wrapper);
  }
  tabStripNew.disabled = tabRegistry.order.length >= MAX_OPEN_TABS;
}

/** Runs `update` immediately, the same as calling it directly, when the View Transitions API isn't available. Where it is, wraps it in a view transition instead — #event-log's own `view-transition-name` (styles.css) scopes the resulting crossfade to just that region. */
function withViewTransition(update: () => void): void {
  if (typeof document.startViewTransition === "function") {
    document.startViewTransition(update);
  } else {
    update();
  }
}

/** Focuses an already-open tab and re-renders the shared DOM from it — a no-op if tabId isn't open or is already active (avoids a pointless clear+replay of the tab you're already looking at). */
function switchToTab(tabId: string): void {
  if (tabId === tabRegistry.activeTabId) return;
  focusTab(tabRegistry, tabId);
  renderTabStrip();
  const tab = activeTab(tabRegistry);
  if (!tab) return;
  syncFormFromTab(tab);
  withViewTransition(() => clearAndReplayEventLog(tab));
  // The sidebar's "active"/"open-in-tab" markers are keyed off which tab is
  // focused and which sessions are open — both just changed.
  void refreshSessionList(sessionSearchInput.value.trim());
}

tabStripNew.addEventListener("click", () => {
  const tab = openNewTab(tabRegistry);
  if (!tab) {
    tabStripCapMessage.hidden = false;
    return;
  }
  tabStripCapMessage.hidden = true;
  renderTabStrip();
  syncFormFromTab(tab);
  clearAndReplayEventLog(tab);
});

function resetToSetup(): void {
  const tab = requireActiveTab();
  if (tab.sessionId) void window.agent.cancelSession(tab.sessionId);
  // Wipes sessionId/workspaceRoot/activeProvider AND events/draftTask/
  // pendingAttachments/provider/mode/planFirst/editingSession/running back to
  // a brand-new tab's defaults — leaving any of those set meant switching
  // away from this tab and back replayed the just-deleted session's whole
  // old history (and repopulated its old draft) instead of showing a clean
  // setup form. `title` is deliberately untouched — the caller (the sidebar
  // delete handler) owns that.
  resetTabToUnconfigured(tab);
  clearEventLog();
  taskInput.disabled = true;
  attachFileBtn.disabled = true;
  runTaskBtn.disabled = true;
  setRunningComposerState(false);
  activeModelBadge.hidden = true;
  editSettingsBtn.hidden = true;
  editSettingsBtn.textContent = "Edit settings…";
  revertCheckpointBtn.hidden = true;
  resetChangesPanel();
  setStartError("");
  // Repaints the workspace text, model/mode/plan-first selects, draft task
  // (now empty), and attachment chips (now empty) from the tab's freshly
  // reset fields — the same restoration a tab switch does, just triggered by
  // this tab's own session having been deleted instead.
  syncFormFromTab(tab);
  setSetupControlsDisabled(false);
  startSessionBtn.disabled = false;
  startSessionBtn.textContent = "Start session";
  setupSection.hidden = false;
  void refreshSessionList(sessionSearchInput.value.trim());
}

newSessionBtn.addEventListener("click", () => tabStripNew.click());
// Lives in the persistent activity-bar (unlike newSessionBtn, which is
// inside the sidebar itself and so disappears when it's collapsed) —
// same ChatGPT/VS Code convention of keeping "new" reachable regardless
// of sidebar state. Proxies to the same existing action, not a new one.
byId<HTMLButtonElement>("new-session-rail-btn").addEventListener("click", () => newSessionBtn.click());

// `triggerEl` is the specific sidebar item that was clicked — previously
// clicking it gave no feedback at all until the resume finished. It's
// optional because resumeSession has no clickable trigger the very first
// time a session is opened programmatically (there isn't one today, but
// keeping this an optional param rather than required avoids assuming
// every future caller has a button to point at).
async function resumeSession(id: string, triggerEl?: HTMLButtonElement): Promise<void> {
  const originalLabel = triggerEl?.textContent ?? null;
  if (triggerEl) {
    triggerEl.disabled = true;
    triggerEl.textContent = "Resuming…";
  }
  try {
    const alreadyOpen = findTabForSession(tabRegistry, id);
    if (alreadyOpen) {
      switchToTab(alreadyOpen.tabId);
      return;
    }

    // Try the still-live in-memory session FIRST, before ever touching disk.
    // A session whose tab was closed (or that's live from before this
    // renderer's own tab bookkeeping existed) keeps running server-side —
    // reopening it must reattach to that same live session, never restart
    // it. Restarting would run it through startSession's "an entry already
    // exists under this id" cleanup path, which resolves every pending
    // approval as denied and disposes the provider (see finalizeEntry) —
    // then rebuilds from whatever loadSession's disk snapshot has, which is
    // only ever written when a task completes, so anything since is lost.
    const liveSnapshot = await window.agent.getLiveSession(id);

    // Only hit disk (and only report "corrupted" for a bad file) once we
    // know there's no live session to reattach to instead.
    const record = liveSnapshot ? null : await window.agent.loadSession(id);
    if (!liveSnapshot && !record) {
      setStartError("Couldn't load this session — the saved file looks corrupted.");
      return;
    }

    // Reuses the current tab if it's still unconfigured (never started a
    // session) — matches today's "+" button's own default-fresh-tab
    // starting point — otherwise opens a new one, respecting the cap. Not
    // claimed any earlier than this: a corrupted/missing record above must
    // leave no stray empty tab behind.
    const current = activeTab(tabRegistry);
    const tab = current && current.sessionId === null ? current : openNewTab(tabRegistry);
    if (!tab) {
      tabStripCapMessage.hidden = false;
      return;
    }
    tabStripCapMessage.hidden = true;

    if (liveSnapshot) {
      // Already running — just point this tab at it and repaint. No
      // startSession call at all, on purpose: see the comment above.
      tab.sessionId = id;
      tab.events = [...liveSnapshot.events];
      tab.title = liveSnapshot.title;
      tab.workspaceRoot = liveSnapshot.workspaceRoot;
      tab.running = lastEventStillRunning(tab.events);
      // LiveSessionSnapshot has no provider/mode/planFirst of its own — only
      // this renderer's own memory of what each session id was started with
      // does (see startedSessionConfigs' doc comment). The one case that
      // memory can't cover is a live session this renderer never itself
      // started (a reload with the main process still holding it) — the
      // safe fallback there is defaultTabConfig() plus a null
      // activeProvider, so applySessionEdits refuses to touch the provider
      // of a session it doesn't actually know the provider of, rather than
      // guessing wrong and destructively restarting it.
      const remembered = startedSessionConfigs.get(id);
      const fallback = defaultTabConfig();
      tab.provider = remembered?.provider ?? fallback.provider;
      tab.mode = remembered?.mode ?? fallback.mode;
      tab.planFirst = remembered?.planFirst ?? fallback.planFirst;
      tab.activeProvider = remembered?.provider ?? null;
      renderTabStrip();
      focusTab(tabRegistry, tab.tabId);
      renderTabStrip();
      syncFormFromTab(tab);
      clearAndReplayEventLog(tab);
      await refreshSessionList(sessionSearchInput.value.trim());
      return;
    }

    const diskRecord = record!;
    tab.events = [...diskRecord.events];
    tab.title = diskRecord.title;
    // Correctness audit finding (session High #1): without this, resuming
    // a session after an app restart silently fell back to whatever the
    // setup form currently showed — including a PLAN-mode/no-planFirst
    // session silently resuming in DEFAULT mode with no plan gating.
    // Falls back to the tab's current value (not a hardcoded default) for
    // any field the disk record doesn't have (a legacy record, or a
    // provider shape providerConfigFromPersisted couldn't convert).
    const restoredProvider = providerConfigFromPersisted(diskRecord.provider);
    if (restoredProvider) tab.provider = restoredProvider;
    if (diskRecord.mode) tab.mode = diskRecord.mode;
    tab.planFirst = diskRecord.planFirst;
    renderTabStrip();
    focusTab(tabRegistry, tab.tabId);
    renderTabStrip();
    syncFormFromTab(tab);
    clearAndReplayEventLog(tab);

    await beginSession(tab, {
      sessionId: diskRecord.id,
      initialMessages: diskRecord.messages,
      priorEvents: diskRecord.events,
      title: diskRecord.title,
      createdAt: diskRecord.createdAt,
      ownerEmail: diskRecord.ownerEmail,
      // Correctness audit finding (session High #2): without this, a
      // checkpoint never survives an app restart — "Revert this task"
      // silently becomes unavailable with no indication to the user.
      checkpointHash: diskRecord.checkpointHash,
      // Final-review finding C3: paired with checkpointHash so
      // startSession can refuse to restore it if this tab's workspace
      // ends up differing from where the checkpoint was actually made.
      checkpointWorkspaceRoot: diskRecord.checkpointWorkspaceRoot,
    });
    tab.title = diskRecord.title;
    renderTabStrip();
  } finally {
    if (triggerEl) {
      triggerEl.disabled = false;
      triggerEl.textContent = originalLabel;
    }
  }
}

function renderSessionList(entries: SessionIndexEntry[]): void {
  for (const el of Array.from(sidebarSessionList.querySelectorAll(".session-item"))) {
    el.remove();
  }
  sessionListEmpty.hidden = entries.length > 0;
  for (const entry of entries) {
    const item = document.createElement("div");
    item.className = "session-item";
    if (entry.id === activeTab(tabRegistry)?.sessionId) item.classList.add("active");
    if (findTabForSession(tabRegistry, entry.id)) item.classList.add("open-in-tab");

    const label = document.createElement("button");
    label.type = "button";
    label.className = "session-item-label";
    label.textContent = entry.title;
    label.addEventListener("click", () => void resumeSession(entry.id, label));

    // Correctness audit finding (session Medium #4): a session whose tab
    // was closed mid-task while it was waiting on a permission/plan
    // approval has no tab left that could ever answer it — it just sits
    // blocked forever with nothing else in the UI showing that. This is
    // the only place that state is visible regardless of whether any tab
    // is open for the session.
    if (entry.waitingForApproval) {
      const badge = document.createElement("span");
      badge.className = "session-item-pending-approval";
      badge.textContent = "⏸";
      badge.title = "Waiting for approval — reopen this session to respond";
      badge.setAttribute("aria-label", "Waiting for approval — reopen this session to respond");
      item.appendChild(badge);
      label.title = `${entry.title} (waiting for approval — reopen to respond)`;
    } else {
      label.title = entry.title;
    }

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "session-item-delete";
    deleteBtn.title = "Delete session";
    deleteBtn.setAttribute("aria-label", `Delete session: ${entry.title}`);
    deleteBtn.textContent = "×";
    deleteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void (async () => {
        await window.agent.deleteSession(entry.id);
        const tabForThisSession = findTabForSession(tabRegistry, entry.id);
        if (tabForThisSession && tabForThisSession.tabId === tabRegistry.activeTabId) {
          tabForThisSession.title = null;
          resetToSetup();
          renderTabStrip();
        } else if (tabForThisSession) {
          closeTab(tabRegistry, tabForThisSession.tabId);
          renderTabStrip();
        }
        await refreshSessionList(sessionSearchInput.value.trim());
      })();
    });

    item.appendChild(label);
    item.appendChild(deleteBtn);
    sidebarSessionList.appendChild(item);
  }
}

async function refreshSessionList(query: string): Promise<void> {
  const entries = query ? await window.agent.searchSessions(query) : await window.agent.listSessions();
  renderSessionList(entries);
}

// web-performance-auditor finding (full-project audit): every keystroke
// here round-tripped through IPC into a disk-backed search on the main
// process with no debounce. Every OTHER refreshSessionList call site
// (delete, tab switch, sign-out, etc.) stays immediate — only live typing
// benefits from waiting for a pause.
const debouncedSearchRefresh = createDebouncer((query: string) => void refreshSessionList(query), 200);
sessionSearchInput.addEventListener("input", () => {
  debouncedSearchRefresh(sessionSearchInput.value.trim());
});

void refreshSessionList("");

/** Captures the composer's current text as a follow-up to send once the running task finishes (see the queuedFollowup field's own doc comment) — attachments aren't included; anything picked while a task is running just waits in tab.pendingAttachments for whatever is sent next, same as before this feature existed. A no-op on an empty composer — nothing to queue. */
function queueFollowup(tab: TabState): void {
  const text = taskInput.value.trim();
  if (!text) return;
  tab.queuedFollowup = tab.queuedFollowup ? `${tab.queuedFollowup}\n\n${text}` : text;
  taskInput.value = "";
  tab.draftTask = "";
  updatePreSendCostEstimate();
  logLine("Queued — will be sent automatically once the current task finishes.", "log-status");
}

stopTaskBtn.addEventListener("click", () => {
  const tab = activeTab(tabRegistry);
  if (!tab?.sessionId) return;
  void window.agent.stopTask(tab.sessionId);
});

runTaskBtn.addEventListener("click", async () => {
  const tab = activeTab(tabRegistry);
  if (!tab?.sessionId) return;
  if (tab.running) {
    queueFollowup(tab);
    return;
  }
  if (!taskInput.value.trim() && tab.pendingAttachments.length === 0) return;
  markFirstTaskSent();
  updateExamplePromptsVisibility(true); // hides the chips: the first task is on its way
  toolCards.clear();
  runTaskBtn.disabled = true;
  tab.running = true;
  setRunningComposerState(true);
  const task = taskInput.value;
  const sentAttachments = tab.pendingAttachments;
  pinnedToBottom = true; // sending a message always brings the reader to the end

  if (task.trim()) {
    logLine(task, "log-task");
    updateWelcome();
    // Stored as a replayable event, not just written straight to the shared
    // DOM, so switching away from this tab mid-task and back reconstructs
    // the user's own sent message too — not just the agent's side of the
    // conversation (see AgentEvent's task.sent case, renderer-only, never
    // emitted by the agent itself).
    tab.events.push({ type: "task.sent", task });
  }
  // A read-only copy of the same chips shown under the sent task bubble,
  // so the log reflects exactly what went out — same chip look as the
  // composer's removable row, just without the × (buildAttachmentChip
  // with no onRemove argument), and appended as the log-task line's next
  // sibling rather than inside it.
  if (sentAttachments.length > 0) {
    const sentChipsRow = document.createElement("div");
    sentChipsRow.className = "attachment-chips sent";
    for (const attachment of sentAttachments) {
      sentChipsRow.appendChild(buildAttachmentChip(attachment));
    }
    eventLog.appendChild(sentChipsRow);
    scrollEventLogToBottom();
  }

  const images = sentAttachments.filter((a) => a.kind === "image");
  const textAttachments = sentAttachments.filter((a) => a.kind === "text");
  const attachments = sentAttachments.length > 0
    ? {
        images: images.map((img) => ({ name: img.name, mediaType: img.mediaType, dataBase64: img.dataBase64 })),
        textAttachments: textAttachments.map((t) => ({ name: t.name, content: t.content })),
      }
    : undefined;

  tab.pendingAttachments = [];
  tab.draftTask = "";
  taskInput.value = "";
  renderAttachmentChips();
  updatePreSendCostEstimate();
  try {
    await window.agent.runTask(tab.sessionId, task, attachments);
    await refreshSessionList(sessionSearchInput.value.trim());
  } catch (err) {
    // Final-review finding I2: runTask now throws (rather than silently
    // proceeding) when a revert is already in progress for this session —
    // correct for sessionRegistry.ts's own in-flight-work guard, but
    // nothing here used to catch it. Left unhandled, the tab stayed
    // "running" forever (the button that would reset it never runs past
    // the throwing await) with no way to send another task or tell what
    // happened — restore the UI to a sendable state and surface why,
    // matching this app's existing "show the real reason" posture (e.g.
    // the revert button's own error path just above).
    tab.running = false;
    if (isActiveTab(tab)) {
      runTaskBtn.disabled = false;
      setRunningComposerState(false);
      logLine(`✗ ${errorMessage(err)}`, "log-error");
    }
  }
});

// "@" in the task box opens a list of the workspace's files. The picker's own key
// handler is added first, so Enter or Tab on a highlighted file never also sends the task.
const mentionPicker = createMentionPicker({
  input: taskInput,
  list: byId<HTMLDivElement>("mention-list"),
  sessionKey: () => activeTab(tabRegistry)?.sessionId ?? null,
  loadFiles: async () => {
    const id = activeTab(tabRegistry)?.sessionId;
    return id ? window.agent.listMentionFiles(id) : [];
  },
  onTextChanged: () => {
    const tab = activeTab(tabRegistry);
    if (tab) tab.draftTask = taskInput.value;
    updatePreSendCostEstimate();
  },
});
taskInput.addEventListener("keydown", (e) => {
  mentionPicker.handleKeydown(e);
});
taskInput.addEventListener("keyup", (e) => {
  // Arrow Up and Down move the highlighted row; only a caret move should re-read the text.
  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) mentionPicker.refresh();
});
taskInput.addEventListener("click", () => mentionPicker.refresh());
taskInput.addEventListener("blur", () => mentionPicker.close());

taskInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (!runTaskBtn.disabled) runTaskBtn.click();
  }
});

taskInput.addEventListener("input", () => {
  const tab = activeTab(tabRegistry);
  if (tab) tab.draftTask = taskInput.value;
  updatePreSendCostEstimate();
  mentionPicker.refresh();
});

window.agent.onSessionsChanged(() => {
  void refreshSessionList(sessionSearchInput.value.trim());
  void syncTabTitlesFromSidebar();
});

/** Sessions get their real title only once their first task completes and they're actually saved to disk (see agent:sessions-changed) — this keeps every open tab's displayed title in sync with that, including tabs that aren't currently focused, without needing a dedicated per-session title-changed event. */
async function syncTabTitlesFromSidebar(): Promise<void> {
  if (tabRegistry.order.length === 0) return;
  const entries = await window.agent.listSessions();
  let changed = false;
  for (const entry of entries) {
    const tab = findTabForSession(tabRegistry, entry.id);
    if (tab && tab.title !== entry.title) {
      tab.title = entry.title;
      changed = true;
    }
  }
  if (changed) renderTabStrip();
}

const authPanelDeps: AuthPanelDeps = {
  onSignedOut: () => refreshSessionList(sessionSearchInput.value.trim()),
};
initAuthPanel(authPanelDeps);

initUpdateBanner();

window.agent.getAuthStatus().then(renderAuthState).catch(() => {});

initFreellmapiPanel();
initFreellmapiFallbackPanel();
void refreshGithubStatus();
