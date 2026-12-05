// Hash-based location: `#pr=<locator>&file=…&commit=…&view=…&dir=…`, so a
// view can be bookmarked or shared. `pr` is the top-level route key — without
// it the app shows the landing. It carries the PR's locator, which is only
// ever compared: a value no open tab has (a shared link, or a legacy
// `owner/repo/number` one) is the server's to read (`POST /api/prs/resolve`). Defaults ("head" scope, unified view,
// single-file view) are omitted. `commit` carries the scope verbatim: a
// single oid, or a commit range `from..to` (lib/scope.ts) — old single-value
// links keep working unchanged.
//
// `dir` expresses the folder ("document") view: when present, the active
// panel shows every file under that folder as one scrollable document, and
// `file` names the active section within it. The scope root (all files) is
// encoded as `dir=/` — an empty param value would read as absent. Old links
// without `dir` keep meaning the single-file view, unchanged.
//
// The `overview` scope value is LEGACY: the Conversation used to be a scope of
// its own (it is a pane now — see `components/ConversationPane.tsx`), so links
// that still carry it are read as "the head scope, with the Conversation pane
// open" rather than as an unknown scope with no files. Nothing produces it any
// more; the pane's open state and width are display prefs, not location, so
// they have no params of their own.

import type { PrLocated } from "@purr/api-types";

export type ViewMode = "unified" | "split";

export const isViewMode = (value: string): value is ViewMode =>
  value === "unified" || value === "split";

export interface HashLocation {
  /** The `pr` value as written: a locator, or text naming a PR for the server to read. */
  pr: string | null;
  file: string | null;
  commit: string | null;
  view: ViewMode | null;
  /** Folder-view root: "" is the whole scope; null means single-file view. */
  dir: string | null;
  /** True only for a legacy overview-scope link: open the Conversation pane. */
  conversation: boolean;
}

/** Whether two refs name the same PR (or are both the landing). */
export const samePrRef = (a: PrLocated | null, b: PrLocated | null): boolean =>
  a === b || (a !== null && b !== null && a.locator === b.locator);

/** `dir` on the wire: "/" stands for the root, since "" would read as absent. */
const parseDirParam = (value: string | null): string | null => {
  if (value === null || value === "") return null;
  return value === "/" ? "" : value.replace(/\/$/, "");
};

const buildDirParam = (dir: string): string => (dir === "" ? "/" : dir);

/** The scope value old links use for what is now the Conversation pane. */
const LEGACY_OVERVIEW_SCOPE = "overview";

export const parseHash = (hash: string): HashLocation => {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const view = params.get("view");
  const scope = params.get("commit");
  const conversation = scope === LEGACY_OVERVIEW_SCOPE;
  return {
    pr: params.get("pr") || null,
    file: params.get("file"),
    commit: conversation ? null : scope,
    view: view && isViewMode(view) ? view : null,
    dir: parseDirParam(params.get("dir")),
    conversation,
  };
};

export const buildHash = (
  pr: PrLocated | null,
  path: string | null,
  scope: string,
  view: ViewMode,
  dir: string | null = null,
): string => {
  const params = new URLSearchParams();
  if (pr) params.set("pr", pr.locator);
  if (path) params.set("file", path);
  if (scope !== "head") params.set("commit", scope);
  if (view !== "unified") params.set("view", view);
  if (dir !== null) params.set("dir", buildDirParam(dir));
  return params.toString();
};
