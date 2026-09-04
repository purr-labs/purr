// Hash-based location: `#file=…&commit=…&view=…`, so a view can be
// bookmarked or shared. Defaults ("head" scope, unified view) are omitted.

export type ViewMode = "unified" | "split";

export const isViewMode = (value: string): value is ViewMode =>
  value === "unified" || value === "split";

export interface HashLocation {
  file: string | null;
  commit: string | null;
  view: ViewMode | null;
}

export const parseHash = (hash: string): HashLocation => {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const view = params.get("view");
  return {
    file: params.get("file"),
    commit: params.get("commit"),
    view: view && isViewMode(view) ? view : null,
  };
};

export const buildHash = (path: string | null, scope: string, view: ViewMode): string => {
  const params = new URLSearchParams();
  if (path) params.set("file", path);
  if (scope !== "head") params.set("commit", scope);
  if (view !== "unified") params.set("view", view);
  return params.toString();
};
