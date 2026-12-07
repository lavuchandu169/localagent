import { BrowserWindow, dialog, ipcMain } from "electron";
import path from "node:path";
import fsPromises from "node:fs/promises";

/**
 * The IPC handlers behind the Keys and Fallback panels. Each one starts the bundled FreeLLMAPI server if
 * it is not running, takes its session token, and passes the call on to freellmapiKeysApi.ts or
 * freellmapiFallbackApi.ts. An error thrown there reaches the panel as a rejected promise with the same
 * message, and the panel shows it.
 */
export function registerFreellmapiIpc(deps: {
  userDataDir: string;
  showOpenDialog: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>;
}): void {
  const { showOpenDialog } = deps;
  const freellmapiUserDataDir = deps.userDataDir;
  // Native Keys panel - every handler below does the same three things:
  // lazily start the bundled server (a no-op if already running, same
  // singleton startFreellmapiServer() every provider path already uses),
  // get the current session token, then delegate to freellmapiKeysApi.ts.
  // Errors thrown there cross the IPC boundary as a rejected promise with
  // the same message - freellmapiPanel.ts's own try/catch renders it.
  async function freellmapiConn(): Promise<{ port: number; token: string }> {
    const { startFreellmapiServer, ensureFreellmapiSessionToken } = await import("./freellmapiHost.js");
    const { port } = await startFreellmapiServer({ userDataDir: freellmapiUserDataDir });
    return { port, token: ensureFreellmapiSessionToken() };
  }

  ipcMain.handle("agent:freellmapi-list-providers", async () => {
    const { listProviders } = await import("./freellmapiKeysApi.js");
    return listProviders(await freellmapiConn());
  });
  ipcMain.handle("agent:freellmapi-list-keys", async () => {
    const { listKeys } = await import("./freellmapiKeysApi.js");
    return listKeys(await freellmapiConn());
  });
  ipcMain.handle("agent:freellmapi-add-key", async (_event, params) => {
    const { addKey } = await import("./freellmapiKeysApi.js");
    return addKey(await freellmapiConn(), params);
  });
  ipcMain.handle("agent:freellmapi-update-key", async (_event, id, params) => {
    const { updateKey } = await import("./freellmapiKeysApi.js");
    return updateKey(await freellmapiConn(), id, params);
  });
  ipcMain.handle("agent:freellmapi-remove-key", async (_event, id) => {
    const { removeKey } = await import("./freellmapiKeysApi.js");
    return removeKey(await freellmapiConn(), id);
  });
  ipcMain.handle("agent:freellmapi-clear-cooldown", async (_event, id) => {
    const { clearCooldown } = await import("./freellmapiKeysApi.js");
    return clearCooldown(await freellmapiConn(), id);
  });
  ipcMain.handle("agent:freellmapi-reveal-key", async (_event, id) => {
    const { revealKey } = await import("./freellmapiKeysApi.js");
    return revealKey(await freellmapiConn(), id);
  });
  ipcMain.handle("agent:freellmapi-preview-import", async (_event, files: Array<{ filename: string; content: string }>) => {
    const { previewImport } = await import("./freellmapiKeysApi.js");
    return previewImport(
      await freellmapiConn(),
      files.map((f) => ({ filename: f.filename, content: Buffer.from(f.content, "base64") }))
    );
  });
  ipcMain.handle("agent:freellmapi-import-selected", async (_event, keys) => {
    const { importSelected } = await import("./freellmapiKeysApi.js");
    return importSelected(await freellmapiConn(), keys);
  });
  ipcMain.handle("agent:freellmapi-update-platform-settings", async (_event, platform, params) => {
    const { updatePlatformSettings } = await import("./freellmapiKeysApi.js");
    return updatePlatformSettings(await freellmapiConn(), platform, params);
  });
  ipcMain.handle("agent:freellmapi-add-custom-provider", async (_event, params) => {
    const { addCustomProvider } = await import("./freellmapiKeysApi.js");
    return addCustomProvider(await freellmapiConn(), params);
  });
  ipcMain.handle("agent:freellmapi-discover-models", async (_event, params) => {
    const { discoverModels } = await import("./freellmapiKeysApi.js");
    return discoverModels(await freellmapiConn(), params);
  });
  ipcMain.handle("agent:freellmapi-probe-custom-provider", async (_event, params) => {
    const { probeCustomProvider } = await import("./freellmapiKeysApi.js");
    return probeCustomProvider(await freellmapiConn(), params);
  });
  ipcMain.handle("agent:freellmapi-pick-import-files", async () => {
    const result = await showOpenDialog({ properties: ["openFile", "multiSelections"] });
    if (result.canceled) return null;
    return Promise.all(
      result.filePaths.map(async (filePath) => ({
        filename: path.basename(filePath),
        content: (await fsPromises.readFile(filePath)).toString("base64"),
      }))
    );
  });
  // Mirrors showOpenDialog's own reasoning above (a captured window
  // reference can go stale by the time a dialog is actually requested) -
  // no existing showSaveDialog wrapper to reuse, so the same
  // getFocusedWindow-with-fallback pattern is inlined here directly.
  ipcMain.handle("agent:freellmapi-export-to-file", async (_event, format: "json" | "env") => {
    // exportKeys() returns the server's real response body verbatim - it
    // already formats both types correctly (including edge cases the
    // server's own comments document: duplicate key names, custom-endpoint
    // base URLs), so this just writes it out unchanged rather than
    // re-implementing formatting a second, buggier time.
    const { exportKeys } = await import("./freellmapiKeysApi.js");
    const content = await exportKeys(await freellmapiConn(), format);
    const parentWindow = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const result = parentWindow
      ? await dialog.showSaveDialog(parentWindow, { defaultPath: `freellmapi-keys.${format}` })
      : await dialog.showSaveDialog({ defaultPath: `freellmapi-keys.${format}` });
    if (result.canceled || !result.filePath) return { saved: false };
    await fsPromises.writeFile(result.filePath, content, "utf-8");
    return { saved: true };
  });
  // Native Fallback panel - second of FreeLLMAPI's vendored dashboard pages
  // reimplemented (Keys, above, was the first). Reuses the same
  // freellmapiConn() helper - no new lifecycle code needed.
  ipcMain.handle("agent:freellmapi-fallback-get-routing", async () => {
    const { getRouting } = await import("./freellmapiFallbackApi.js");
    return getRouting(await freellmapiConn());
  });
  ipcMain.handle("agent:freellmapi-fallback-update-routing", async (_event, params) => {
    const { updateRouting } = await import("./freellmapiFallbackApi.js");
    return updateRouting(await freellmapiConn(), params);
  });
  ipcMain.handle("agent:freellmapi-fallback-get-models", async () => {
    const { getModelList } = await import("./freellmapiFallbackApi.js");
    return getModelList(await freellmapiConn());
  });
  ipcMain.handle("agent:freellmapi-fallback-update-models", async (_event, entries) => {
    const { updateModelList } = await import("./freellmapiFallbackApi.js");
    return updateModelList(await freellmapiConn(), entries);
  });
  ipcMain.handle("agent:freellmapi-fallback-sort-models", async (_event, preset) => {
    const { sortModelList } = await import("./freellmapiFallbackApi.js");
    return sortModelList(await freellmapiConn(), preset);
  });
}
