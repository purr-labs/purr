/**
 * Whether purr is running inside the desktop app (Tauri, the system webview)
 * rather than a standard browser tab.
 *
 * Scoped by `data-shell="desktop"` on `<html>`, stamped by the server when
 * launched with `shell: "desktop"` (spec §3.3).
 */
export const isDesktopShell = (): boolean =>
  typeof document !== "undefined" && document.documentElement.dataset.shell === "desktop";

/**
 * Whether purr is running inside the macOS desktop shell, where the native
 * title bar is overlaid (`TitleBarStyle::Overlay`) and `Toolbar` acts as the
 * window drag region. Kept false on Windows, Linux, and browsers so Tauri's
 * injected `drag.js` never intercepts toolbar `mousedown` events elsewhere.
 */
export const isMacDesktopShell = (): boolean =>
  isDesktopShell() && document.documentElement.dataset.platform === "macos";
