// Hash-based location: `#pr=owner/repo/number&file=…&commit=…&view=…`, so a
// view can be bookmarked or shared. `pr` is the top-level route key — without
// it the app shows the landing. Defaults ("head" scope, unified view) are
// omitted.

import type { PrRefPayload } from "@purr/api-types";

export type ViewMode = "unified" | "split";

export const isViewMode = (value: string): value is ViewMode =>
  value === "unified" || value === "split";

export interface HashLocation {
  pr: PrRefPayload | null;
  file: string | null;
  commit: string | null;
  view: ViewMode | null;
}

/** The `pr` hash param: `owner/repo/number`. Case-insensitive, like GitHub. */
export const parsePrParam = (value: string | null): PrRefPayload | null => {
  if (!value) return null;
  const match = /^([^/]+)\/([^/]+)\/(\d+)$/.exec(value);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return { owner: match[1].toLowerCase(), repo: match[2].toLowerCase(), number: Number(match[3]) };
};

export const buildPrParam = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}/${number}`;

export const parseHash = (hash: string): HashLocation => {
  const params = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const view = params.get("view");
  return {
    pr: parsePrParam(params.get("pr")),
    file: params.get("file"),
    commit: params.get("commit"),
    view: view && isViewMode(view) ? view : null,
  };
};

export const buildHash = (
  pr: PrRefPayload | null,
  path: string | null,
  scope: string,
  view: ViewMode,
): string => {
  const params = new URLSearchParams();
  if (pr) params.set("pr", buildPrParam(pr));
  if (path) params.set("file", path);
  if (scope !== "head") params.set("commit", scope);
  if (view !== "unified") params.set("view", view);
  return params.toString();
};
