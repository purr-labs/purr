/**
 * Paged, conditional traversal of an artifact list (spec §2.1, §5.1).
 *
 * Every page is revalidated on every load, in order: a 304 on page 1 says
 * nothing about page 2. A 304 carries no Link header, so a revalidated page
 * reuses its stored `hasNext`.
 */
import type {
  ArtifactSelection,
  ChangeOperations,
  ProviderArtifact,
} from "../providers/operations.ts";
import { artifactPageKey, listedArtifact, type ListedArtifact } from "./identity.ts";
import type { ArtifactStore } from "./store.ts";

export const ARTIFACT_PAGE_CAP = 10;
/** The versions a list page holds at most: the page size the provider is asked for. */
export const ARTIFACT_PAGE_SIZE = 100;
/** The most versions a discovery can list. */
export const MAX_LISTED_ARTIFACTS = ARTIFACT_PAGE_CAP * ARTIFACT_PAGE_SIZE;

/** A list's versions without their bodies, which only the store holds (`ListedArtifact`). */
export interface LoadedList {
  readonly items: readonly ListedArtifact[];
  readonly truncated: boolean;
}

/**
 * `onPage` is handed each page's artifacts, bodies included (a revalidated page's too), and
 * awaited before the next page is read: the store may evict a page once the next one is stored.
 */
export const loadArtifactList = async (
  ops: Pick<ChangeOperations, "artifactsPage">,
  store: ArtifactStore,
  listKey: string,
  selection: ArtifactSelection,
  cap: number = ARTIFACT_PAGE_CAP,
  onPage?: (items: readonly ProviderArtifact[]) => Promise<void>,
): Promise<LoadedList> => {
  const items: ListedArtifact[] = [];
  for (let page = 1; page <= cap; page++) {
    const key = artifactPageKey(listKey, page);
    const stored = store.page(key);
    let current: { items: readonly ProviderArtifact[]; hasNext: boolean };
    try {
      const result = await ops.artifactsPage(selection, page, stored?.validator ?? null);
      if (result.kind === "not-modified") {
        // A 304 with nothing stored to reuse cannot be served; stop rather than guess.
        if (!stored) return { items, truncated: true };
        current = stored;
      } else {
        store.putPage(key, result);
        current = result;
      }
    } catch (error) {
      if (page === 1) throw error;
      return { items, truncated: true };
    }
    items.push(...current.items.map(listedArtifact));
    await onPage?.(current.items);
    if (!current.hasNext) return { items, truncated: false };
  }
  return { items, truncated: true };
};
