/**
 * External images through GitHub's camo (spec: external images §4.2). purr's server runs on the
 * reader's machine, so only a proxy GitHub runs hides the reader from an image's host; camo URLs
 * are signed with GitHub's key, so purr asks GitHub for them by rendering `![](<href>)` through
 * `POST /markdown`. An answer is trusted only where its camo URL decodes to exactly the href
 * asked for; anything else leaves that image held.
 */
import { createCache, type CacheAccount, type DisposerScope } from "./cache.ts";

/** The largest source href sent: its hex doubles in the camo URL, which a minted token wraps. */
export const MAX_CAMO_SOURCE_BYTES = 2048;
/** The largest request document. */
export const MAX_CAMO_BODY_BYTES = 262_144;
/** The most images in one request document (`MAX_ASSET_URLS`, one block's worth). */
const MAX_CAMO_IMAGES = 100;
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

/** `hrefs` in request documents: at most `MAX_CAMO_IMAGES` each, and `MAX_CAMO_BODY_BYTES`. */
const camoBatches = (hrefs: readonly string[]): { doc: string; hrefs: string[] }[] => {
  const batches: { doc: string; hrefs: string[] }[] = [];
  let current: string[] = [];
  let bytes = 0;
  const close = (): void => {
    batches.push({ doc: current.map(imageParagraph).join("\n\n"), hrefs: current });
    current = [];
    bytes = 0;
  };
  for (const href of hrefs) {
    const size = Buffer.byteLength(imageParagraph(href), "utf8") + 2;
    const full = current.length >= MAX_CAMO_IMAGES || bytes + size > MAX_CAMO_BODY_BYTES;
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
const CAMO_PATH = /^\/([0-9a-f]{40,64})\/((?:[0-9a-f]{2})+)$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** The href a camo URL leads to, or null unless it is exactly camo's shape. */
const camoDestination = (src: string): string | null => {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.host !== CAMO_HOST || url.username || url.password) {
    return null;
  }
  // `new URL` drops an empty `?` or `#`; the source as written must have neither.
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(src)) return null;
  const path = CAMO_PATH.exec(url.pathname);
  if (!path) return null;
  try {
    return UTF8.decode(Buffer.from(path[2]!, "hex"));
  } catch {
    return null;
  }
};

/**
 * The camo URL for each asked href, from one answer's HTML: every image's source is checked, and
 * one is taken only when it is exactly camo's shape and leads to an href asked for. An href two
 * different camo URLs lead to is taken from neither.
 */
export const camoMatches = (html: string, asked: ReadonlySet<string>): Map<string, string> => {
  const found = new Map<string, string>();
  const conflicted = new Set<string>();
  for (const [, src] of html.matchAll(IMG_SRC)) {
    const href = camoDestination(src!);
    if (href === null || !asked.has(href)) continue;
    const prior = found.get(href);
    if (prior !== undefined && prior !== src) conflicted.add(href);
    else found.set(href, src!);
  }
  for (const href of conflicted) found.delete(href);
  return found;
};

export interface CamoResolver {
  /** The camo URL of each href it could resolve; never throws, and an href it can't is absent. */
  resolve(hrefs: readonly string[]): Promise<Map<string, string>>;
}

/**
 * One identity context's camo resolver: cached per account host and href (positive answers
 * only, never persisted), asking GitHub once per request document for the hrefs not cached, and
 * keeping an answer only while the account it was asked as is still the one served.
 */
export const createCamoResolver = (deps: {
  renderMarkdownHtml: (text: string) => Promise<string>;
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
        const asked = new Set(batch);
        const generation = deps.account.generation();
        let html: string;
        try {
          html = await deps.renderMarkdownHtml(doc);
        } catch {
          continue;
        }
        // Asked as an account no longer served: neither used nor kept.
        if (deps.account.generation() !== generation) continue;
        for (const [href, camo] of camoMatches(html, asked)) {
          cache.put(keyOf(href), { kind: "ok", value: camo });
          resolved.set(href, camo);
        }
      }
      return resolved;
    },
  };
};
