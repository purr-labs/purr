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
import type { ProviderArtifact } from "../providers/operations.ts";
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
  prKey: string,
  { key, fingerprint }: Version,
): ProviderArtifact | NotSearched["reason"] => {
  const held = body(prKey, fingerprint);
  if (held === undefined || held.id !== key) return "not-held";
  if (artifactBodyBytes(held) > MAX_ARTIFACT_BODY_BYTES) return "too-large";
  if (held.format === "unsupported") return "unsupported";
  return held;
};

/** `searchArtifacts`, naming also the versions it held but ran out of time for. */
const matchVersions = async (
  body: ArtifactService["body"],
  prKey: string,
  versions: readonly Version[],
  query: ParsedQuery,
  signal: AbortSignal | undefined,
): Promise<{ answer: ArtifactSearchPayload; unreached: readonly Version[] }> => {
  const held: { version: Version; source: string }[] = [];
  const notSearched: NotSearched[] = [];
  for (const { key, fingerprint } of versions) {
    const version = { key, fingerprint };
    const found = searchable(body, prKey, version);
    if (typeof found === "string") notSearched.push({ ...version, reason: found });
    else held.push({ version, source: found.body });
  }
  const matches: ArtifactSearchMatch[] = [];
  let total = 0;
  const matching = openMatching(query, signal);
  try {
    for (const [index, { version, source }] of held.entries()) {
      // Plain text matches on the event loop: other requests, and a cancellation, get in between.
      await nextTurn();
      const lines = splitLines(source);
      const found = await collectMatches(
        lines.map((text, at) => ({ text, at })),
        matching,
        ({ at }, span) => ({ at, span }),
      );
      total += found.total;
      for (const { at, span } of found.results.slice(0, MAX_RESULTS - matches.length)) {
        matches.push({
          ...version,
          line: at + 1,
          excerpt: excerptAround(lines[at] ?? "", span),
          context: contextOf(lines, at, span),
        });
      }
      if (found.timedOut) {
        // The one cut off counts as reached only if something was found in it.
        const unreached = held.slice(found.total > 0 ? index + 1 : index);
        return {
          answer: { matches, total, notSearched, timedOut: true },
          unreached: unreached.map((one) => one.version),
        };
      }
    }
  } finally {
    matching.close();
  }
  return { answer: { matches, total, notSearched }, unreached: [] };
};

/**
 * Searches `versions` of PR `prKey` among the bodies `body` holds, in order, keeping the first
 * `MAX_RESULTS` matches and counting them all. Asks the provider nothing: a version not held is
 * named in `notSearched`. A regex out of time keeps what it found (`timedOut`).
 */
export const searchArtifacts = async (
  body: ArtifactService["body"],
  prKey: string,
  versions: readonly Version[],
  query: ParsedQuery,
  signal?: AbortSignal,
): Promise<ArtifactSearchPayload> =>
  (await matchVersions(body, prKey, versions, query, signal)).answer;

/**
 * `searchArtifacts` over the PR's newest list as `reload` reads it again: each page is searched as
 * it is handed over, so a list larger than the store is searched whole. Each page has a regex
 * deadline of its own (waiting for the provider doesn't use it up), and the first one to pass ends
 * the matching. Every version not matched against is in `notSearched`, those a timeout left out
 * included.
 */
export const loadAndSearchArtifacts = async (
  reload: (onPage: (items: readonly ProviderArtifact[]) => Promise<void>) => Promise<void>,
  prKey: string,
  versions: readonly Version[],
  query: ParsedQuery,
  signal?: AbortSignal,
): Promise<ArtifactSearchPayload> => {
  const matches: ArtifactSearchMatch[] = [];
  const notSearched: NotSearched[] = [];
  let left = versions;
  let total = 0;
  let timedOut = false;
  /** What ended the matching (a cancellation), once something did. */
  const failed: unknown[] = [];

  await reload(async (items) => {
    if (timedOut || failed.length > 0) return;
    const wanted = new Set(left.map(({ key }) => key));
    const page = new Map(
      items.filter(({ id }) => wanted.has(id)).map((item) => [artifactFingerprint(item), item]),
    );
    const here = left.filter(({ key, fingerprint }) => page.get(fingerprint)?.id === key);
    if (here.length === 0) return;
    try {
      const { answer, unreached } = await matchVersions(
        (_prKey, fingerprint) => page.get(fingerprint),
        prKey,
        here,
        query,
        signal,
      );
      matches.push(...answer.matches);
      notSearched.push(...answer.notSearched);
      total += answer.total;
      timedOut = answer.timedOut === true;
      const done = new Set(here);
      left = [...left.filter((version) => !done.has(version)), ...unreached];
    } catch (error) {
      // Not thrown into the list's read, which other requests may have joined.
      failed.push(error);
    }
  });
  if (failed.length > 0) throw failed[0];

  notSearched.push(
    ...left.map(({ key, fingerprint }) => ({ key, fingerprint, reason: "not-held" as const })),
  );
  const nameOf = ({ key, fingerprint }: Version): string => `${key} ${fingerprint}`;
  const order = new Map(versions.map((version, index) => [nameOf(version), index]));
  const asAsked = (a: Version, b: Version): number =>
    (order.get(nameOf(a)) ?? 0) - (order.get(nameOf(b)) ?? 0);
  return {
    matches: matches.toSorted(asAsked).slice(0, MAX_RESULTS),
    total,
    notSearched: notSearched.toSorted(asAsked),
    ...(timedOut ? { timedOut: true as const } : {}),
  };
};
