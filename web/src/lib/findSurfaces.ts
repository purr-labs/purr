import type { UiState } from "../store.ts";
import type { FindSources } from "./findSources.ts";

// The mounted panes find can search, by panel id. Apart from `findSources.ts`, which reads queries,
// so that the store can ask what a pane shows.

export interface RegisteredFindSurface {
  readonly docId: () => string | null;
  readonly activePath: () => string | null;
  readonly anchorKey?: () => { section: string; key: string } | null;
  readonly canSearchWholeFile?: () => boolean;
  readonly readSources: (state: UiState) => FindSources;
  readonly searchWholeFile?: (query: string, path: string | null) => void;
}
const surfaces = new Map<string, RegisteredFindSurface>();
const listeners = new Set<() => void>();
export const notifyFindSurface = (_panelId: string): void => {
  listeners.forEach((listener) => listener());
};
export const subscribeFindSurfaces = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getFindSurface = (panelId: string): RegisteredFindSurface | undefined =>
  surfaces.get(panelId);
export const registerFindSurface = (
  panelId: string,
  surface: RegisteredFindSurface,
): (() => void) => {
  surfaces.set(panelId, surface);
  notifyFindSurface(panelId);
  return () => {
    if (surfaces.get(panelId) !== surface) return;
    surfaces.delete(panelId);
    notifyFindSurface(panelId);
  };
};
