// Images in a PR's content: the server decides how each one is loaded, under the binding
// incarnation the content was read under. Markdown renders twice: a first pass leaves every
// image the server must judge without a source and collects its URL, and once the server's
// answer is in, a second pass gives each its disposition. Repo-relative images read the
// change's own file at its head, under the same incarnation. On a surface that reads for no
// change (a commit tab opened with no PR, browse), the server judges them with no account and
// mints none.

import { useCallback, useMemo, useRef, type DependencyList } from "react";
import { useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import {
  GLOBAL_ASSET_URLS_ROUTE,
  MAX_ASSET_URLS,
  prApiPath,
  type AssetUrlDisposition,
  type AssetUrlsPayload,
  type GlobalAssetUrlsBody,
  type PrLocated,
} from "@purr/api-types";
import { api, ApiError } from "../api.ts";
import type { ResolvedImage } from "../lib/heldImage.ts";
import type { ReadScope } from "../lib/prRef.ts";
import { useReadScope } from "../lib/readScope.tsx";
import { refreshActing } from "./acting.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { assetUrlsKey, globalAssetUrlsKey, prKey } from "./keys.ts";
import { repoRawUrl } from "./raw.ts";
import { useSessionImageBase } from "./session.ts";

/**
 * Resolves an image URL as written for one render pass; null leaves it with no source, and a held
 * answer leaves it with none but its key.
 */
export type ImageResolve = (url: string) => ResolvedImage;

/** A URL with a scheme, or rooted at an origin: the server judges it, never the client. */
const JUDGED = /^(?:[a-z][a-z0-9+.-]*:|\/)/i;

/**
 * The URL the server judges for an image written as `src`, resolved against the page's own
 * origin (a rooted `/api/…` is judged as purr's own); null for a repo-relative path.
 */
export const judgedImageUrl = (src: string): string | null => {
  if (!JUDGED.test(src.trim())) return null;
  try {
    return new URL(src.trim(), window.location.origin).href;
  } catch {
    return null;
  }
};

/** The PR's dispositions for `urls`, minted under `incarnation`, in order. */
export const assetUrlsQuery = (
  pr: PrLocated,
  incarnation: string,
  urls: readonly string[],
): QueryDef<AssetUrlDisposition[]> =>
  defineQuery<AssetUrlDisposition[]>({
    class: "resolution",
    account: "local",
    queryKey: assetUrlsKey(pr, incarnation, urls),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      const dispositions: AssetUrlDisposition[] = [];
      try {
        for (let at = 0; at < urls.length; at += MAX_ASSET_URLS) {
          const answer = await api<AssetUrlsPayload>(`${prApiPath(pr)}/asset-urls`, {
            method: "POST",
            body: JSON.stringify({ incarnation, urls: urls.slice(at, at + MAX_ASSET_URLS) }),
            signal,
          });
          dispositions.push(...answer.urls);
        }
      } catch (error) {
        // The content was read under a binding that has ended: the PR's acting answer is read
        // again, and its new incarnation re-reads the content, whose images mint again.
        if (error instanceof ApiError && error.code === "binding-gone" && incarnation !== "") {
          void refreshActing(pr);
        }
        throw error;
      }
      return dispositions;
    },
  });

/**
 * The dispositions of `urls` on a surface that reads for no change, in order: judged with no
 * account, never minted, so an image purr reads only through a change stays unloaded.
 */
export const globalAssetUrlsQuery = (urls: readonly string[]): QueryDef<AssetUrlDisposition[]> =>
  defineQuery<AssetUrlDisposition[]>({
    class: "resolution",
    account: "local",
    queryKey: globalAssetUrlsKey(urls),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      const dispositions: AssetUrlDisposition[] = [];
      for (let at = 0; at < urls.length; at += MAX_ASSET_URLS) {
        const body: GlobalAssetUrlsBody = { urls: urls.slice(at, at + MAX_ASSET_URLS) };
        const answer = await api<AssetUrlsPayload>(GLOBAL_ASSET_URLS_ROUTE, {
          method: "POST",
          body: JSON.stringify(body),
          signal,
        });
        dispositions.push(...answer.urls);
      }
      return dispositions;
    },
  });

/** The dispositions query a render observes: one observer, whichever of them it is. */
type DispositionsQuery = UseQueryOptions<AssetUrlDisposition[]>;

const NO_DISPOSITIONS: DispositionsQuery = {
  queryKey: assetUrlsKey("none", "", []),
  enabled: false,
  queryFn: (): Promise<AssetUrlDisposition[]> => Promise.reject(new Error("nothing to mint")),
};

/** How a render pass answers the images the server judges. */
type Judge = (judged: string) => string | null;

const resolverOf =
  (relative: (path: string) => string | null, judge: Judge): ImageResolve =>
  (src) => {
    const judged = judgedImageUrl(src);
    if (judged !== null) return judge(judged);
    return relative(src.trim().replace(/^\.\//, ""));
  };

/**
 * The relative-image reader for content under `scope`: the change's own file at its head,
 * through the scoped repo read, carrying the content's incarnation so the server refuses it
 * once that binding has ended. Null while the change's session is not known (`pending`).
 */
const useRelativeImages = (
  scope: ReadScope,
  incarnation: string | null | undefined,
): { resolve: (path: string) => string | null; pending: boolean } => {
  const base = useSessionImageBase(scope.kind === "pr" ? scope.pr : null);
  const pending = scope.kind === "pr" && (base === undefined || incarnation === undefined);
  const resolve = useCallback(
    (path: string) => {
      if (scope.kind !== "pr" || base === undefined || incarnation === undefined || !path) {
        return null;
      }
      return repoRawUrl(scope, base.repo, path, base.head, incarnation);
    },
    [scope, base, incarnation],
  );
  return { resolve, pending };
};

export interface MintedRender<T> {
  readonly rendered: T;
  /**
   * For an image that failed to load: asks for its mint once more (a token can expire, or
   * its binding end, between minting and loading). Once per image: false once that image
   * already has, or when it was not minted; the image then shows as failed.
   */
  readonly retryImage: (src: string) => boolean;
  /**
   * Every image has its final answer: the server's dispositions are in (or their request
   * failed), and relative images have the session they resolve against. An image with no
   * source once settled is not coming (blocked, or not loadable).
   */
  readonly settled: boolean;
}

/**
 * Renders content whose images the server judges: `render` runs with an image resolver, first
 * leaving every judged image without a source while its URL is collected, then, once the
 * PR's dispositions for them are in, mapping each (`minted` to its token URL, `direct` as
 * written, `blocked` to none). Under the global scope the URLs are judged for no change
 * (`globalAssetUrlsQuery`), and none is minted. Content with no judged image renders once and
 * asks nothing.
 * `incarnation` is the content's (`ContentIncarnation`, or the PR's current one for text
 * not read from the server); undefined while unknown, when judged images wait.
 */
export const useMintedRender = <T>(
  render: (resolve: ImageResolve) => T,
  deps: DependencyList,
  incarnation: string | null | undefined,
): MintedRender<T> => {
  const scope = useReadScope();
  const client = useQueryClient();
  const { resolve: relative, pending: relativePending } = useRelativeImages(scope, incarnation);
  const first = useMemo(() => {
    const judged = new Set<string>();
    let readsRelative = false;
    const rendered = render(
      resolverOf(
        (path) => {
          readsRelative = true;
          return relative(path);
        },
        (url) => {
          judged.add(url);
          return null;
        },
      ),
    );
    return { rendered, urls: [...judged], readsRelative };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `render` is described by `deps`
  }, [relative, ...deps]);
  const pr = scope.kind === "pr" ? scope.pr : null;
  const minting = pr !== null && incarnation !== undefined && first.urls.length > 0;
  // With no change to read as, nothing is minted: the server judges the URLs for none.
  const judging = minting || (pr === null && first.urls.length > 0);
  const query = useMemo(
    (): DispositionsQuery =>
      minting
        ? assetUrlsQuery(pr, incarnation ?? "", first.urls)
        : judging
          ? globalAssetUrlsQuery(first.urls)
          : NO_DISPOSITIONS,
    [minting, judging, pr, incarnation, first.urls],
  );
  const { data: dispositions, isError } = useQuery(query);
  // Unjudged when the change's incarnation is not known yet: those images still wait.
  const answered = first.urls.length === 0 || (judging && (dispositions !== undefined || isError));
  const settled = answered && !(first.readsRelative && relativePending);
  const rendered = useMemo(() => {
    if (dispositions === undefined || !judging) return first.rendered;
    const byUrl = new Map(first.urls.map((url, at) => [url, dispositions[at]] as const));
    return render(
      resolverOf(relative, (url) => {
        const disposition = byUrl.get(url);
        if (disposition?.kind === "minted") return disposition.url;
        if (disposition?.kind === "direct") return url;
        return null;
      }),
    );
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the first pass carries `deps`
  }, [first, dispositions, judging]);
  // The images (by the URL as written) that have had their one re-mint under this mint. Per
  // image, not per query: one image's re-mint must not use up another's. Keyed by the written
  // URL, not the minted one, so a re-mint that answers a new URL still counts for the same image;
  // a new mint (another PR or incarnation) starts afresh, and nothing else does: not the query
  // options object being rebuilt (Show all renders again with the same images), nor its URL list
  // growing, as each written URL keeps its own entry. The set lives with this mount, not the cached
  // query, so a remount starts afresh too: an image that stays broken costs one asset-urls read
  // per mount that shows it (a virtualized comment row, each time it scrolls back in), never a
  // loop, since each mount re-mints it at most once.
  const mint = minting ? `${prKey(pr)}\n${incarnation ?? ""}` : null;
  const reminted = useRef<{ mint: string | null; urls: Set<string> } | null>(null);
  const retryImage = useCallback(
    (src: string): boolean => {
      const at = minting
        ? (dispositions?.findIndex((d) => d.kind === "minted" && d.url === src) ?? -1)
        : -1;
      const written = first.urls[at];
      if (reminted.current?.mint !== mint) reminted.current = { mint, urls: new Set() };
      if (written === undefined || reminted.current.urls.has(written)) return false;
      reminted.current.urls.add(written);
      void client.refetchQueries({ queryKey: query.queryKey, exact: true });
      return true;
    },
    [client, minting, dispositions, first.urls, query, mint],
  );
  return { rendered, retryImage, settled };
};
