// Hand-written CommonJS, not compiled from TypeScript: Electron's sandboxed
// preload context is the one place ESM support is still inconsistent, and
// this file is small enough that hand-authoring sidesteps the issue
// entirely. Exposes a narrow bridge — the renderer never gets raw
// ipcRenderer or require (contextIsolation: true, nodeIntegration: false).
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agent", {
  startSession: (config, resume) => ipcRenderer.invoke("agent:start-session", config, resume),
  runTask: (sessionId, task, attachments) => ipcRenderer.invoke("agent:run-task", sessionId, task, attachments),
  respondPermission: (sessionId, callId, approved, approvedHunkIds, remember) =>
    ipcRenderer.invoke("agent:respond-permission", sessionId, callId, approved, approvedHunkIds, remember),
  listCommandRules: (workspaceRoot) => ipcRenderer.invoke("command-rules:list", workspaceRoot),
  removeCommandRule: (workspaceRoot, command) => ipcRenderer.invoke("command-rules:remove", workspaceRoot, command),
  respondPlan: (sessionId, approved) => ipcRenderer.invoke("agent:respond-plan", sessionId, approved),
  cancelSession: (sessionId) => ipcRenderer.invoke("agent:cancel-session", sessionId),
  stopTask: (sessionId) => ipcRenderer.invoke("agent:stop-task", sessionId),
  getCheckpoint: (sessionId) => ipcRenderer.invoke("agent:get-checkpoint", sessionId),
  revertCheckpoint: (sessionId) => ipcRenderer.invoke("agent:revert-checkpoint", sessionId),
  getChanges: (sessionId) => ipcRenderer.invoke("agent:get-changes", sessionId),
  pickWorkspace: () => ipcRenderer.invoke("agent:pick-workspace"),
  pickAttachments: (limit) => ipcRenderer.invoke("agent:pick-attachments", limit),
  listMentionFiles: (sessionId) => ipcRenderer.invoke("agent:list-mention-files", sessionId),
  listCachedModels: () => ipcRenderer.invoke("agent:list-cached-models"),
  cachedModelSizes: () => ipcRenderer.invoke("agent:cached-model-sizes"),
  deleteCachedModel: (id) => ipcRenderer.invoke("agent:delete-cached-model", id),
  searchHfModels: (query) => ipcRenderer.invoke("agent:search-hf-models", query),
  cancelDownload: () => ipcRenderer.invoke("agent:cancel-download"),
  getHardwareInfo: () => ipcRenderer.invoke("agent:hardware-info"),
  getDiagnostics: () => ipcRenderer.invoke("agent:diagnostics"),
  logRendererError: (entry) => ipcRenderer.invoke("agent:log-renderer-error", entry),
  openErrorLog: () => ipcRenderer.invoke("agent:open-error-log"),
  canRateOnStore: () => ipcRenderer.invoke("agent:can-rate-on-store"),
  rateOnStore: () => ipcRenderer.invoke("agent:rate-on-store"),
  loadOrganization: (workspaceRoot) => ipcRenderer.invoke("organization:load", workspaceRoot),
  saveOrganization: (workspaceRoot, org) => ipcRenderer.invoke("organization:save", workspaceRoot, org),
  runInitiative: (workspaceRoot, initiativeId) => ipcRenderer.invoke("organization:run-initiative", workspaceRoot, initiativeId),
  onEvent: (callback) => {
    const listener = (_event, sessionId, agentEvent) => callback(sessionId, agentEvent);
    ipcRenderer.on("agent:event", listener);
    return () => ipcRenderer.removeListener("agent:event", listener);
  },
  onOrganizationSessionStarted: (callback) => {
    const listener = (_event, sessionId, initiativeId) => callback(sessionId, initiativeId);
    ipcRenderer.on("organization:session-started", listener);
    return () => ipcRenderer.removeListener("organization:session-started", listener);
  },
  onDownloadProgress: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("agent:model-progress", listener);
    return () => ipcRenderer.removeListener("agent:model-progress", listener);
  },
  googleSignIn: () => ipcRenderer.invoke("agent:google-sign-in"),
  githubConnect: () => ipcRenderer.invoke("agent:github-connect"),
  githubStatus: () => ipcRenderer.invoke("agent:github-status"),
  githubDisconnect: () => ipcRenderer.invoke("agent:github-disconnect"),
  getGithubSettings: () => ipcRenderer.invoke("agent:get-github-settings"),
  saveGithubSettings: (settings) => ipcRenderer.invoke("agent:save-github-settings", settings),
  onGithubDeviceCode: (callback) => {
    const listener = (_event, code) => callback(code);
    ipcRenderer.on("agent:github-device-code", listener);
    return () => ipcRenderer.removeListener("agent:github-device-code", listener);
  },
  signOut: () => ipcRenderer.invoke("agent:sign-out"),
  getAuthStatus: () => ipcRenderer.invoke("agent:auth-status"),
  listSessions: () => ipcRenderer.invoke("agent:list-sessions"),
  searchSessions: (query) => ipcRenderer.invoke("agent:search-sessions", query),
  loadSession: (id) => ipcRenderer.invoke("agent:load-session", id),
  getLiveSession: (id) => ipcRenderer.invoke("agent:get-live-session", id),
  updateSessionSettings: (id, updates) => ipcRenderer.invoke("agent:update-session-settings", id, updates),
  deleteSession: (id) => ipcRenderer.invoke("agent:delete-session", id),
  onSessionsChanged: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("agent:sessions-changed", listener);
    return () => ipcRenderer.removeListener("agent:sessions-changed", listener);
  },
  onCloudSyncScopeWarning: (callback) => {
    const listener = () => callback();
    ipcRenderer.on("agent:cloud-sync-scope-warning", listener);
    return () => ipcRenderer.removeListener("agent:cloud-sync-scope-warning", listener);
  },
  onUpdateStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("agent:update-status", listener);
    return () => ipcRenderer.removeListener("agent:update-status", listener);
  },
  installUpdate: () => ipcRenderer.invoke("agent:install-update"),
  openUpdateFile: () => ipcRenderer.invoke("agent:open-update-file"),
  checkForUpdates: () => ipcRenderer.invoke("agent:check-for-updates"),
  getUpdateSource: () => ipcRenderer.invoke("agent:update-source"),
  listMcpServers: () => ipcRenderer.invoke("agent:list-mcp-servers"),
  addMcpServer: (input) => ipcRenderer.invoke("agent:add-mcp-server", input),
  testMcpServer: (input) => ipcRenderer.invoke("agent:test-mcp-server", input),
  removeMcpServer: (id) => ipcRenderer.invoke("agent:remove-mcp-server", id),
  onMcpServerStatusChanged: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("agent:mcp-server-status-changed", listener);
    return () => ipcRenderer.removeListener("agent:mcp-server-status-changed", listener);
  },
  getGoogleSettings: () => ipcRenderer.invoke("agent:get-google-settings"),
  saveGoogleSettings: (settings) => ipcRenderer.invoke("agent:save-google-settings", settings),
  getAnthropicSettings: () => ipcRenderer.invoke("agent:get-anthropic-settings"),
  saveAnthropicSettings: (settings) => ipcRenderer.invoke("agent:save-anthropic-settings", settings),
  getOpenAISettings: () => ipcRenderer.invoke("agent:get-openai-settings"),
  saveOpenAISettings: (settings) => ipcRenderer.invoke("agent:save-openai-settings", settings),
  getGeminiSettings: () => ipcRenderer.invoke("agent:get-gemini-settings"),
  saveGeminiSettings: (settings) => ipcRenderer.invoke("agent:save-gemini-settings", settings),
  freellmapiListProviders: () => ipcRenderer.invoke("agent:freellmapi-list-providers"),
  freellmapiListKeys: () => ipcRenderer.invoke("agent:freellmapi-list-keys"),
  freellmapiAddKey: (params) => ipcRenderer.invoke("agent:freellmapi-add-key", params),
  freellmapiUpdateKey: (id, params) => ipcRenderer.invoke("agent:freellmapi-update-key", id, params),
  freellmapiRemoveKey: (id) => ipcRenderer.invoke("agent:freellmapi-remove-key", id),
  freellmapiClearCooldown: (id) => ipcRenderer.invoke("agent:freellmapi-clear-cooldown", id),
  freellmapiRevealKey: (id) => ipcRenderer.invoke("agent:freellmapi-reveal-key", id),
  freellmapiPreviewImport: (files) => ipcRenderer.invoke("agent:freellmapi-preview-import", files),
  freellmapiImportSelected: (keys) => ipcRenderer.invoke("agent:freellmapi-import-selected", keys),
  freellmapiUpdatePlatformSettings: (platform, params) => ipcRenderer.invoke("agent:freellmapi-update-platform-settings", platform, params),
  freellmapiAddCustomProvider: (params) => ipcRenderer.invoke("agent:freellmapi-add-custom-provider", params),
  freellmapiDiscoverModels: (params) => ipcRenderer.invoke("agent:freellmapi-discover-models", params),
  freellmapiProbeCustomProvider: (params) => ipcRenderer.invoke("agent:freellmapi-probe-custom-provider", params),
  openExternal: (url) => ipcRenderer.invoke("agent:open-external", url),
  freellmapiPickImportFiles: () => ipcRenderer.invoke("agent:freellmapi-pick-import-files"),
  freellmapiExportToFile: (format) => ipcRenderer.invoke("agent:freellmapi-export-to-file", format),
  freellmapiFallbackGetRouting: () => ipcRenderer.invoke("agent:freellmapi-fallback-get-routing"),
  freellmapiFallbackUpdateRouting: (params) => ipcRenderer.invoke("agent:freellmapi-fallback-update-routing", params),
  freellmapiFallbackGetModels: () => ipcRenderer.invoke("agent:freellmapi-fallback-get-models"),
  freellmapiFallbackUpdateModels: (entries) => ipcRenderer.invoke("agent:freellmapi-fallback-update-models", entries),
  freellmapiFallbackSortModels: (preset) => ipcRenderer.invoke("agent:freellmapi-fallback-sort-models", preset),
});
