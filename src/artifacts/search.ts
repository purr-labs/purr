/**
 * Searching a PR's artifacts: their source, line by line, in the versions asked for. Every line
 * goes through `openMatching`, so a regex runs in its worker, against its deadline. The text is
 * untrusted: an answer holds it as plain text only.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  MAX_ARTIFACT_BODY_BYTES,
  type ArtifactSearchMatch,
  type ArtifactSearchPayload,
} from "@purr/api-types";
import {
  excerptAround,
  splitLines,
  type ArtifactContext,
  type MatchSpan,
} from "@purr/search-query";
import { collectMatches, MAX_RESULTS, openMatching, type ParsedQuery } from "../diffSearch.ts";
import type { ChangeKey } from "../providers/dispatch.ts";
import type { ProviderArtifact } from "../providers/operations.ts";
import { REGEX_SEARCH_DEADLINE_MS, SearchTimedOutError } from "../regexSearchService.ts";
import { artifactBodyBytes, artifactFingerprint } from "./identity.ts";
import type { ArtifactService } from "./service.ts";

type Version = Pick<ArtifactSearchMatch, "key" | "fingerprint">;
type NotSearched = ArtifactSearchPayload["notSearched"][number];

/** Lines shown on each side of a match, and the most characters of each line shown. */
const CONTEXT_LINES = 6;
const MAX_CONTEXT_LINE_LENGTH = 400;

const contextOf = (lines: readonly string[], at: number, span: MatchSpan): ArtifactContext => {
  const first = Math.max(0, at - CONTEXT_LINES);
  const { text, ...match } = excerptAround(lines[at] ?? "", span, MAX_CONTEXT_LINE_LENGTH);
  return {
    from: first + 1,
    lines: lines
      .slice(first, at + CONTEXT_LINES + 1)
      .map((line, index) =>
        first + index === at
          ? text
          : excerptAround(line, { start: 0, end: 0 }, MAX_CONTEXT_LINE_LENGTH).text,
      ),
    match,
  };
};

/**
 * The artifact to search for `version`, or why there is none. A version that isn't this PR's, or
 * isn't its key's, is "not-held" before anything else is said of it.
 */
const searchable = (
  body: ArtifactService["body"],
  prKey: ChangeKey,
  { key, fingerprint }: Version,
): ProviderArtifact | NotSearched["reason"] => {
  const held = body(prKey, fingerprint);
  if (held === undefined || held.id !== key) return "not-held";
  if (artifactBodyBytes(held) > MAX_ARTIFACT_BODY_BYTES) return "too-large";
  if (held.format === "unsupported") return "unsupported";
  return held;
};

/** `versions` as they can be searched: the source of each one held, and why the others aren't. */
const sortOut = (
  body: ArtifactService["body"],
  prKey: ChangeKey,
  versions: readonly Version[],
): { held: { version: Version; source: string }[]; notSearched: NotSearched[] } => {
  const held: { version: Version; source: string }[] = [];
  const notSearched: NotSearched[] = [];
  for (const { key, fingerprint } of versions) {
    const version = { key, fingerprint };
    const found = searchable(body, prKey, version);
    if (typeof found === "string") notSearched.push({ ...version, reason: found });
    else held.push({ version, source: found.body });
  }
  return { held, notSearched };
};

const notReached = ({ version }: { version: Version }): NotSearched => ({
  ...version,
  reason: "not-reached",
});

/** Sorts what names a version into the order `versions` were asked in. */
const orderOf = (versions: readonly Version[]): ((a: Version, b: Version) => number) => {
  const nameOf = ({ key, fingerprint }: Version): string => `${key} ${fingerprint}`;
  const order = new Map(versions.map((version, index) => [nameOf(version), index]));
  return (a, b) => (order.get(nameOf(a)) ?? 0) - (order.get(nameOf(b)) ?? 0);
};

/**
 * How much of a body is split, and how many of its lines are matched, before the event loop takes
 * another turn: a body is untrusted, and may be megabytes of line ends.
 */
const SPLIT_CHARS = 1 << 18;
const LINES_PER_TURN = 10_000;

/** `splitLines(source)`, a piece per turn of the event loop. Stops short once `signal` aborts. */
const splitInTurns = async (source: string, signal: AbortSignal | undefined): Promise<string[]> => {
  const lines: string[] = [];
  let from = 0;
  for (;;) {
    // Cut only after a `\n`, so no line ending is ever cut in two.
    const cut = source.indexOf("\n", from + SPLIT_CHARS);
    if (cut === -1) {
      for (const line of splitLines(source.slice(from))) lines.push(line);
      return lines;
    }
    const piece = splitLines(source.slice(from, cut + 1));
    piece.pop(); // what follows the last `\n`: the next piece's
    for (const line of piece) lines.push(line);
    from = cut + 1;
    await nextTurn();
    if (signal?.aborted) return lines;
  }
};

/**
 * Searches `versions` of PR `prKey` among the bodies `body` holds, in order, keeping the first
 * `MAX_RESULTS` matches and counting them all. Asks the provider nothing: a version not held is
 * named in `notSearched`. A regex out of time keeps what it found (`timedOut`), and names the
 * versions it held but didn't reach.
 */
export const searchArtifacts = async (
  body: ArtifactService["body"],
  prKey: ChangeKey,
  versions: readonly Version[],
  query: ParsedQuery,
  signal?: AbortSignal,
): Promise<ArtifactSearchPayload> => {
  const { held, notSearched } = sortOut(body, prKey, versions);
  const matches: ArtifactSearchMatch[] = [];
  let total = 0;
  const matching = openMatching(query, signal);
  try {
    for (const [index, { version, source }] of held.entries()) {
      // Plain text matches on the event loop: other requests, and a cancellation, get in between.
      await nextTurn();
      const lines = await splitInTurns(source, matching.signal);
      const found: { at: number; span: MatchSpan }[] = [];
      let count = 0;
      let timedOut = false;
      for (let from = 0; !timedOut && (from === 0 || from < lines.length); from += LINES_PER_TURN) {
        if (from > 0) await nextTurn();
        const batch = await collectMatches(
          lines.slice(from, from + LINES_PER_TURN).map((text, i) => ({ text, at: from + i })),
          matching,
          ({ at }, span) => ({ at, span }),
        );
        count += batch.total;
        timedOut = batch.timedOut;
        found.push(...batch.results.slice(0, MAX_RESULTS - matches.length - found.length));
      }
      total += count;
      for (const { at, span } of found) {
        matches.push({
          ...version,
          line: at + 1,
          span,
          excerpt: excerptAround(lines[at] ?? "", span),
          context: contextOf(lines, at, span),
        });
      }
      if (timedOut) {
        // The one cut off counts as reached only if something was found in it.
        const left = held.slice(count > 0 ? index + 1 : index).map(notReached);
        return {
          matches,
          total,
          notSearched: [...notSearched, ...left].toSorted(orderOf(versions)),
          timedOut: true,
        };
      }
    }
  } finally {
    matching.close();
  }
  return { matches, total, notSearched };
};

/**
 * `searchArtifacts` over the PR's newest list as `reload` reads it again: each page is searched as
 * it is handed over, so a list larger than the store is searched whole. A regex has `budgetMs` for
 * all the pages together, not counting the time their reads take: a request that joined the list's
 * read waits for the matching. Every version not matched against is in `notSearched`.
 */
export const loadAndSearchArtifacts = async (
  reload: (onPage: (items: readonly ProviderArtifact[]) => Promise<void>) => Promise<void>,
  prKey: ChangeKey,
  versions: readonly Version[],
  query: ParsedQuery,
  signal?: AbortSignal,
  budgetMs: number = REGEX_SEARCH_DEADLINE_MS,
): Promise<ArtifactSearchPayload> => {
  const matches: ArtifactSearchMatch[] = [];
  const notSearched: NotSearched[] = [];
  let left = versions;
  let total = 0;
  let timedOut = false;
  let budgetLeft = budgetMs;
  /** What ended the matching (a cancellation), once something did. */
  const failed: unknown[] = [];

  /** One page's search, which runs out of time once the load's budget is spent. */
  const searchPage = async (
    body: ArtifactService["body"],
    here: readonly Version[],
  ): Promise<ArtifactSearchPayload> => {
    // Plain text matches in linear time: only a regex is timed, as in every search.
    if (query.query.kind !== "regex") {
      return await searchArtifacts(body, prKey, here, query, signal);
    }
    const budget = new AbortController();
    const startedAt = performance.now();
    // Aborted with the matcher's own reason, it ends the search as the matcher's deadline does.
    const timer = setTimeout(() => budget.abort(new SearchTimedOutError()), budgetLeft);
    try {
      const either = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
      return await searchArtifacts(body, prKey, here, query, either);
    } finally {
      clearTimeout(timer);
      budgetLeft = Math.max(0, budgetLeft - (performance.now() - startedAt));
    }
  };

  await reload(async (items) => {
    if (failed.length > 0) return;
    const wanted = new Set(left.map(({ key }) => key));
    const page = new Map(
      items.filter(({ id }) => wanted.has(id)).map((item) => [artifactFingerprint(item), item]),
    );
    const here = left.filter(({ key, fingerprint }) => page.get(fingerprint)?.id === key);
    if (here.length === 0) return;
    const done = new Set(here);
    left = left.filter((version) => !done.has(version));
    const body: ArtifactService["body"] = (_prKey, fingerprint) => page.get(fingerprint);
    if (timedOut) {
      const late = sortOut(body, prKey, here);
      notSearched.push(...late.notSearched, ...late.held.map(notReached));
      return;
    }
    try {
      const answer = await searchPage(body, here);
      matches.push(...answer.matches);
      notSearched.push(...answer.notSearched);
      total += answer.total;
      timedOut = answer.timedOut === true;
    } catch (error) {
      // Not thrown into the list's read, which other requests may have joined.
      failed.push(error);
    }
  });
  if (failed.length > 0) throw failed[0];

  notSearched.push(
    ...left.map(({ key, fingerprint }) => ({ key, fingerprint, reason: "not-held" as const })),
  );
  const asAsked = orderOf(versions);
  return {
    matches: matches.toSorted(asAsked).slice(0, MAX_RESULTS),
    total,
    notSearched: notSearched.toSorted(asAsked),
    ...(timedOut ? { timedOut: true as const } : {}),
  };
};
