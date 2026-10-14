/**
 * Whether purr is running inside the desktop app (Tauri, the system webview)
 * rather than a standard browser tab.
 *
 * Scoped by `data-shell="desktop"` on `<html>`, stamped by the server when
 * launched with `shell: "desktop"` (spec §3.3).
 */
export const isDesktopShell = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.shell === "desktop";
