// Images in a PR's content: the server decides how each one is loaded, under the binding
// incarnation the content was read under. Markdown renders twice: a first pass leaves every
// image the server must judge without a source and collects its URL, and once the server's
// answer is in, a second pass gives each its disposition. Repo-relative images read the
// change's own file at its head, under the same incarnation. On a surface that reads for no
// change (a commit tab opened with no PR, browse), the server judges them with no account and
// mints none.

import { useCallback, useMemo, useRef, useState, type DependencyList } from "react";
import { useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import {
  GLOBAL_ASSET_URLS_ROUTE,
  MAX_ASSET_URLS,
  prApiPath,
  type AssetUrlDisposition,
  type AssetUrlsBody,
  type AssetUrlsPayload,
  type ContentSource,
  type GlobalAssetUrlsBody,
  type PrLocated,
} from "@purr/api-types";
import { api, ApiError } from "../api.ts";
import { imageKeyOf, type ResolvedImage } from "../lib/heldImage.ts";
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
  source: ContentSource,
): QueryDef<AssetUrlDisposition[]> =>
  defineQuery<AssetUrlDisposition[]>({
    class: "resolution",
    account: "local",
    queryKey: assetUrlsKey(pr, incarnation, source, urls),
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: async ({ signal }) => {
      const dispositions: AssetUrlDisposition[] = [];
      try {
        for (let at = 0; at < urls.length; at += MAX_ASSET_URLS) {
          const answer = await api<AssetUrlsPayload>(`${prApiPath(pr)}/asset-urls`, {
            method: "POST",
            body: JSON.stringify({
              incarnation,
              urls: urls.slice(at, at + MAX_ASSET_URLS),
              source,
            } satisfies AssetUrlsBody),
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
  queryKey: assetUrlsKey("none", "", "unpublished", []),
  enabled: false,
  queryFn: (): Promise<AssetUrlDisposition[]> => Promise.reject(new Error("nothing to mint")),
};

/** How a render pass answers the images the server judges. */
type Judge = (judged: string) => ResolvedImage;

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
   * source once settled is not coming (blocked, not loadable), or waits for the reader (held).
   */
  readonly settled: boolean;
  /** This render's held and unavailable images, and the reader's answers to them. */
  readonly images: BlockImages;
}

/** One block's held images: those it leaves unloaded until the reader asks. */
export interface BlockImages {
  /**
   * Held (and unavailable) images of this render, by `imageKeyOf(url)`: `host` is the host a held
   * one loads from, null for one unavailable (its dispositions could not be read).
   */
  readonly byKey: ReadonlyMap<string, { url: string; host: string | null }>;
  /** Loads every image with this key in this block, as written. */
  readonly load: (key: string) => void;
  /** Asks the server for this render's dispositions again (the "unavailable" Retry). */
  readonly retryDispositions: () => void;
  /**
   * For an image loaded through `mintedSrc` that failed: the key its Load offers (the image as
   * written), when the server allowed one (`directFallback`, camo only); else null.
   */
  readonly fallbackOf: (mintedSrc: string) => string | null;
}

/** The keys the reader has loaded, for the content (its judged URLs, read under `incarnation`). */
interface Consent {
  /** The content's judged URLs, by value: a new render of the same content keeps the Loads. */
  readonly content: string;
  readonly incarnation: string | null | undefined;
  readonly keys: ReadonlySet<string>;
}

const NO_KEYS: ReadonlySet<string> = new Set();

/**
 * Renders content whose images the server judges: `render` runs with an image resolver, first
 * leaving every judged image without a source while its URL is collected, then, once the
 * PR's dispositions for them are in, mapping each (`minted` to its token URL, `direct` as
 * written, `held` to a held image until the reader loads it, `blocked` to none; when the
 * dispositions cannot be read, each is held as unavailable, offering Retry). Under the global scope the URLs are judged for no change
 * (`globalAssetUrlsQuery`), and none is minted. Content with no judged image renders once and
 * asks nothing.
 * `incarnation` is the content's (`ContentIncarnation`, or the PR's current one for text
 * not read from the server); undefined while unknown, when judged images wait. `source` says
 * whether GitHub already has the content as shown (`ContentSource`).
 */
export const useMintedRender = <T>(
  render: (resolve: ImageResolve) => T,
  deps: DependencyList,
  incarnation: string | null | undefined,
  source: ContentSource,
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
        ? assetUrlsQuery(pr, incarnation ?? "", first.urls, source)
        : judging
          ? globalAssetUrlsQuery(first.urls)
          : NO_DISPOSITIONS,
    [minting, judging, pr, incarnation, first.urls, source],
  );
  const { data: dispositions, isError } = useQuery(query);
  // Unjudged when the change's incarnation is not known yet: those images still wait.
  const answered = first.urls.length === 0 || (judging && (dispositions !== undefined || isError));
  // The reader's Loads, for this content only: new content (the set of its judged URLs) or
  // another incarnation asks again, and returning to the earlier content asks again too. Kept
  // beside what it was given for, so it is dropped in render, never in an effect.
  const [consent, setConsent] = useState<Consent | null>(null);
  // Judged URLs are parsed hrefs: none holds a newline. Sorted: the same images reordered are
  // the same content.
  const content = useMemo(() => first.urls.toSorted().join("\n"), [first.urls]);
  const current =
    consent !== null && consent.content === content && consent.incarnation === incarnation;
  if (consent !== null && !current) setConsent(null);
  const loaded = current ? consent.keys : NO_KEYS;
  const unavailable = dispositions === undefined && isError && judging;
  const second = useMemo(() => {
    const byKey = new Map<string, { url: string; host: string | null }>();
    if ((dispositions === undefined && !unavailable) || !judging) {
      return { rendered: first.rendered, byKey };
    }
    const byUrl = new Map(first.urls.map((url, at) => [url, dispositions?.[at]] as const));
    const rendered = render(
      resolverOf(relative, (url): ResolvedImage => {
        if (unavailable) {
          byKey.set(imageKeyOf(url), { url, host: null });
          return { held: { url, unavailable: true } };
        }
        const disposition = byUrl.get(url);
        if (disposition?.kind === "minted") {
          // A camo read the reader chose to replace with the image as written (its fallback).
          if (disposition.directFallback && loaded.has(imageKeyOf(url))) return url;
          return disposition.url;
        }
        if (disposition?.kind === "direct") return url;
        if (disposition?.kind === "held") {
          const key = imageKeyOf(url);
          if (loaded.has(key)) return url;
          byKey.set(key, { url, host: disposition.host });
          return { held: { url } };
        }
        return null;
      }),
    );
    return { rendered, byKey };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the first pass carries `deps`
  }, [first, dispositions, judging, unavailable, loaded]);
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
  const load = useCallback(
    (key: string) =>
      setConsent((prior) => {
        const keys =
          prior !== null && prior.content === content && prior.incarnation === incarnation
            ? prior.keys
            : NO_KEYS;
        return { content, incarnation, keys: new Set([...keys, key]) };
      }),
    [content, incarnation],
  );
  const retryDispositions = useCallback(() => {
    void client.refetchQueries({ queryKey: query.queryKey, exact: true });
  }, [client, query]);
  const fallbackOf = useCallback(
    (mintedSrc: string): string | null => {
      const at =
        dispositions?.findIndex(
          (d) => d.kind === "minted" && d.directFallback !== undefined && d.url === mintedSrc,
        ) ?? -1;
      const written = first.urls[at];
      return written === undefined ? null : imageKeyOf(written);
    },
    [dispositions, first.urls],
  );
  const images = useMemo(
    (): BlockImages => ({ byKey: second.byKey, load, retryDispositions, fallbackOf }),
    [second.byKey, load, retryDispositions, fallbackOf],
  );
  const settled = answered && !(first.readsRelative && relativePending);
  return { rendered: second.rendered, retryImage, settled, images };
};
