/**
 * External images through GitHub's camo (spec: external images §4.2). purr's server runs on the
 * reader's machine, so only a proxy GitHub runs hides the reader from an image's host; camo URLs
 * are signed with GitHub's key, so purr asks GitHub for them by rendering `![](<href>)` through
 * `POST /markdown`. An answer is trusted only where its camo URL decodes to exactly the href
 * asked for; anything else leaves that image held.
 */
import { MAX_ASSET_URLS } from "@purr/api-types";

import { createCache, type CacheAccount, type DisposerScope } from "./cache.ts";

/** The largest source href sent: its hex doubles in the camo URL, which a minted token wraps. */
export const MAX_CAMO_SOURCE_BYTES = 2048;
/** The largest request body, as sent (its JSON). */
export const MAX_CAMO_BODY_BYTES = 262_144;
export const CAMO_HOST = "camo.githubusercontent.com";

/**
 * The href sent to GitHub for `url`, fragment-free (an image request never carries one), or null
 * when it may not go: not http(s), carrying userinfo, holding a backslash (no lossless Markdown
 * escape is known for one), or over `MAX_CAMO_SOURCE_BYTES`.
 */
export const camoEligibleHref = (url: URL): string | null => {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  const bare = new URL(url.href);
  bare.hash = "";
  const href = bare.href;
  if (href.includes("\\")) return null;
  if (Buffer.byteLength(href, "utf8") > MAX_CAMO_SOURCE_BYTES) return null;
  return href;
};

/**
 * One image paragraph per href, as GitHub's Markdown reads the href back unchanged: inside an
 * angle-bracket destination, with `&` written `&amp;` (an entity is decoded there). A canonical
 * href has no `<`, `>`, whitespace or backslash left to escape.
 */
const imageParagraph = (href: string): string => `![](<${href.replaceAll("&", "&amp;")}>)`;

/** The request body for a document (`renderMarkdownHtml`'s). */
const camoBody = (doc: string): string => JSON.stringify({ text: doc, mode: "gfm" });
const EMPTY_BODY_BYTES = Buffer.byteLength(camoBody(""), "utf8");
/** The bytes a JSON string's content takes in the body (its quotes aside). */
const jsonBytesOf = (text: string): number => Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
/** A paragraph's bytes in the body, with the separator before it. */
const bodyBytesOf = (paragraph: string): number => jsonBytesOf(paragraph) + jsonBytesOf("\n\n");

/**
 * `hrefs` in request documents: at most `MAX_ASSET_URLS` images each (one block's worth), and a
 * body of at most `MAX_CAMO_BODY_BYTES`.
 */
const camoBatches = (hrefs: readonly string[]): { doc: string; hrefs: string[] }[] => {
  const batches: { doc: string; hrefs: string[] }[] = [];
  let current: string[] = [];
  let bytes = EMPTY_BODY_BYTES;
  const close = (): void => {
    batches.push({ doc: current.map(imageParagraph).join("\n\n"), hrefs: current });
    current = [];
    bytes = EMPTY_BODY_BYTES;
  };
  for (const href of hrefs) {
    const size = bodyBytesOf(imageParagraph(href));
    const full = current.length >= MAX_ASSET_URLS || bytes + size > MAX_CAMO_BODY_BYTES;
    if (current.length > 0 && full) close();
    current.push(href);
    bytes += size;
  }
  if (current.length > 0) close();
  return batches;
};

/** The request documents for `hrefs` (`camoBatches`). */
export const camoRequestDocs = (hrefs: readonly string[]): string[] =>
  camoBatches(hrefs).map((batch) => batch.doc);

const IMG_SRC = /<img\b[^>]*?\ssrc="([^"]*)"/g;
/** Camo's shape, as written: matched on the raw source, never on a parsed (normalized) URL. */
const CAMO_SRC = new RegExp(
  `^https://${CAMO_HOST.replaceAll(".", "\\.")}/[0-9a-f]{40,64}/((?:[0-9a-f]{2})+)$`,
);

/**
 * The camo URL for each asked href, from one answer's HTML: every image's source is checked, and
 * one is taken only when it is exactly camo's shape and its path holds exactly the asked href's
 * UTF-8 bytes. An href two different camo URLs lead to is taken from neither.
 */
export const camoMatches = (html: string, asked: ReadonlySet<string>): Map<string, string> => {
  const byHex = new Map(
    [...asked].map((href) => [Buffer.from(href, "utf8").toString("hex"), href]),
  );
  const found = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const [, src] of html.matchAll(IMG_SRC)) {
    const hex = CAMO_SRC.exec(src!)?.[1];
    const href = hex === undefined ? undefined : byHex.get(hex);
    if (href === undefined) continue;
    const prior = found.get(href);
    if (prior !== undefined && prior !== src) conflicted.add(href);
    else found.set(href, src!);
  }
  for (const href of conflicted) found.delete(href);
  return found;
};

/** One account's view for a resolution: its renders, and whether it is still the one served. */
export interface CamoSession {
  render(text: string): Promise<string>;
  current(): boolean;
}

export interface CamoResolver {
  /** The camo URL of each href it could resolve; never throws, and an href it can't is absent. */
  resolve(hrefs: readonly string[]): Promise<Map<string, string>>;
}

/**
 * One identity context's camo resolver: cached per account host and href (positive answers
 * only, never persisted), asking GitHub once per request document for the hrefs not cached. A
 * resolution asks as one account throughout (`session`), and answers nothing once that account is
 * no longer the one served.
 */
export const createCamoResolver = (deps: {
  session: () => Promise<CamoSession>;
  account: CacheAccount;
  scope: DisposerScope;
  host: () => string;
}): CamoResolver => {
  const cache = createCache<string, string>(
    {
      name: "camo",
      invalidation: { on: "shared" },
      okTtlMs: Infinity,
      failureTtlMs: 0,
      maxEntries: 2_000,
    },
    { account: deps.account, scope: deps.scope },
    (k) => k,
  );
  return {
    resolve: async (hrefs) => {
      const none = new Map<string, string>();
      let session: CamoSession;
      try {
        session = await deps.session();
      } catch {
        return none;
      }
      const host = deps.host();
      const keyOf = (href: string): string => `${host}\n${href}`;
      const resolved = new Map<string, string>();
      const misses: string[] = [];
      for (const href of new Set(hrefs)) {
        const cached = cache.peek(keyOf(href));
        if (cached?.kind === "ok") resolved.set(href, cached.value);
        else misses.push(href);
      }
      for (const { doc, hrefs: batch } of camoBatches(misses)) {
        // Another account is served now: nothing more is asked, and nothing is answered.
        if (!session.current()) return none;
        let html: string;
        try {
          html = await session.render(doc);
        } catch {
          continue;
        }
        if (!session.current()) return none;
        for (const [href, camo] of camoMatches(html, new Set(batch))) {
          cache.put(keyOf(href), { kind: "ok", value: camo });
          resolved.set(href, camo);
        }
      }
      return session.current() ? resolved : none;
    },
  };
};
