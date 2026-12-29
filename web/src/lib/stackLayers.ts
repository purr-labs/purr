// Pure helpers over `PrStack`/`PrStackLayer` (stacked-PRs design §3): turning
// one layer into the `PrRefPayload`/`PrIdentity` pair `openPr`/
// `openPrBackground` need to seed a background tab. No fetching, no store
// reads — every caller (`StackMap.tsx`, `Toolbar.tsx`, `SessionsMenu.tsx`)
// supplies the stack and ref it already has.

import type {
  PrIdentity,
  PrRefPayload,
  PrStack,
  PrStackLayer,
  PrStackSummary,
} from "@purr/api-types";

/** The `PrRefPayload` for one layer of `ref`'s own stack: the same repo, the
 * layer's own number, and the locator the server named the layer with. */
export const layerRef = (ref: PrRefPayload, layer: PrStackLayer): PrRefPayload => ({
  ...(ref.host === undefined ? {} : { host: ref.host }),
  locator: layer.locator,
  repoPath: ref.repoPath,
  repoName: ref.repoName,
  repoOwner: ref.repoOwner,
  ...(ref.scopes === undefined ? {} : { scopes: ref.scopes }),
  number: layer.number,
  ...(ref.needsAccount === undefined ? {} : { needsAccount: ref.needsAccount }),
  ...(ref.subjectsKey === undefined ? {} : { subjectsKey: ref.subjectsKey }),
  ...(ref.webLinks === undefined ? {} : { webLinks: ref.webLinks }),
});

/**
 * A seeded `PrIdentity` for a layer that is not open yet — enough for the
 * new tab's card and label to show something before its own session or
 * identity fetch lands. `baseRefName` is the layer directly below this one
 * (by position), or `stack.baseRefName` for position 1 — and also the
 * fallback when the layer below is absent, which happens when the viewer
 * cannot see it (design §2.1's "malformed entries are skipped").
 *
 * `asOf` MUST be the `asOf` of the identity the stack itself came from —
 * never wall-clock "now". Identities merge by keeping the newer `asOf`, so a
 * seed stamped "now" outranks the real identity answer replayed out of the
 * 30s server cache, and the reopened layer tab would then sit there with no
 * `stack` of its own for the rest of the page session.
 */
export const layerIdentity = (stack: PrStack, layer: PrStackLayer, asOf: string): PrIdentity => {
  const below = stack.layers.find((entry) => entry.position === layer.position - 1);
  return {
    title: layer.title,
    state: layer.state,
    isDraft: layer.isDraft,
    headRefName: layer.headRefName,
    baseRefName: below ? below.headRefName : stack.baseRefName,
    asOf,
  };
};

/** The compact `Stack #131 · 23/25` chip text shared by the toolbar
 * capsule, the tab card, the stack map's header, and the dashboard's
 * per-row chip (`PrBrowser.tsx`) — that last caller only ever has a
 * `PrStackSummary` (no `layers`), hence the `Pick` rather than the fuller
 * `PrStack`, which also satisfies it structurally. */
export const stackChipLabel = (
  stack: Pick<PrStackSummary, "number" | "position" | "size">,
): string => `Stack #${stack.number} · ${stack.position}/${stack.size}`;
