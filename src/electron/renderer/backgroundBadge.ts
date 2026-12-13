/** The text and tooltip of the status-bar badge for background commands. Kept apart from renderer.ts so it can be tested. */
export function formatBackgroundBadge(running: Array<{ id: string; command: string }>): { text: string; title: string } | null {
  if (running.length === 0) return null;
  return {
    text: running.length === 1 ? "▶ 1 background command" : `▶ ${running.length} background commands`,
    title: `Running in the background (they stop when you cancel the task or quit the app):\n${running.map((c) => `${c.id}: ${c.command}`).join("\n")}`,
  };
}
