// The real-data repro of "comments shown on completely unrelated lines",
// pinned: cli/cli#14104 (public) — GitHub's review threads as purr's
// `listReviewThreads` maps them, the parsed real `git diff` of two files at
// head and in the single-commit scope aa0538e, and the real blob-to-blob
// line map between head and that commit. Fetched read-only on 2026-09-02
// (see web/src/test/fixtures/cli-cli-14104.json). Each case names the row
// the OLD numeric rule put the thread on, so the bug stays documented.

import { scopeDiffRevs } from "../test/fixtures.tsx";
import { describe, expect, it } from "vitest";

import type { DiffFile, LineMapPayload, ReviewThreadPayload, Side } from "@purr/api-types";

import fixture from "../test/fixtures/cli-cli-14104.json";
import { excerptAround } from "./inbox.ts";
import { parseDiffHunk } from "@purr/diff";
import {
  anchorSource,
  diffSides,
  placeThreads,
  presentRows,
  threadsAt,
  type AnchorSession,
  type LineMapLookup,
} from "./threadPlacement.ts";

const AA = "aa0538ecaa4a47f79f53264309837dc1a9be6341";
const TEST_FILE = "internal/config/auth_config_test.go";
const CONFIG = "internal/config/config.go";

// oxlint-disable-next-line no-unsafe-type-assertion -- JSON fixture typed at the boundary
const threads = fixture.threads as ReviewThreadPayload[];
// The fixture predates blob oids on DiffFile; placement never reads them.
const diffs = Object.fromEntries(
  Object.entries(fixture.diffs).map(([key, diff]) => [
    key,
    // oxlint-disable-next-line no-unsafe-type-assertion -- JSON fixture typed at the boundary
    { ...diff, oldBlob: null, newBlob: null } as DiffFile,
  ]),
);
// oxlint-disable-next-line no-unsafe-type-assertion -- JSON fixture typed at the boundary
const lineMaps = fixture.lineMaps as Record<string, LineMapPayload>;
const session: AnchorSession = {
  base: fixture.session.base,
  head: fixture.session.head,
  commits: fixture.session.commits.map((c: any) => ({ ...c, left: c.left ?? "mock" })),
  // oxlint-disable-next-line no-unsafe-type-assertion -- only path/oldPath are read
  headFiles: fixture.session.headFiles as AnchorSession["headFiles"],
  sinceRevs: [],
};
const lookup: LineMapLookup = (from, to) =>
  lineMaps[`${from.rev}:${from.path}->${to.rev}:${to.path}`];

const thread = (id: string): ReviewThreadPayload => threads.find((t) => t.id === id)!;
/** The content GitHub itself says was commented on: the last line of its diffHunk. */
const commented = (t: ReviewThreadPayload): string => parseDiffHunk(t.diffHunk).at(-1)!.text;
const rowText = (diff: DiffFile, side: Side, line: number): string | undefined =>
  diff.hunks
    .flatMap((hunk) => hunk.lines)
    .find((row) => (side === "RIGHT" ? row.newNumber : row.oldNumber) === line)?.text;
const place = (ts: ReviewThreadPayload[], scope: string, diff: DiffFile) =>
  placeThreads(
    ts,
    session,
    diffSides(scopeDiffRevs(session, scope), diff)!,
    lookup,
    presentRows(diff.hunks),
  );

describe("real data: cli/cli#14104", () => {
  const live = thread("PRRT_kwDODKw3uc6X3bCc"); // "We need one more test case…", head 1025 (1019–1025)
  const headTest = diffs[`head:${TEST_FILE}`]!;
  const commitTest = diffs[`${AA}:${TEST_FILE}`]!;

  it("head scope: a live thread sits on GitHub's `line`, whose text is the commented content", () => {
    expect(commented(live)).toBe("\t\t},");
    const result = place([live], "head", headTest);
    expect(threadsAt(result.groups, "RIGHT", 1025).map((t) => t.id)).toEqual([live.id]);
    expect(rowText(headTest, "RIGHT", 1025)).toBe("\t\t},");
    // The whole 1019–1025 range is marked.
    expect([...result.ranges].length).toBe(7);
  });

  it("commit scope aa0538e: the SAME content is line 1026 there — the old numeric rule showed line 1025, an unrelated row", () => {
    // What purr used to render the thread under (the user's report):
    expect(rowText(commitTest, "RIGHT", 1025)).toBe("\t\t\twantFound: true,");
    const result = place([live], AA, commitTest);
    expect(threadsAt(result.groups, "RIGHT", 1025)).toEqual([]);
    expect(threadsAt(result.groups, "RIGHT", 1026).map((t) => t.id)).toEqual([live.id]);
    expect(rowText(commitTest, "RIGHT", 1026)).toBe(commented(live));
    expect(result.byId.get(live.id)).toMatchObject({ side: "RIGHT", line: 1026, startLine: 1020 });
  });

  it("the inbox excerpt (head, same rule) highlights exactly the row the file view hosts the thread under", () => {
    const placed = place([live], "head", headTest).byId.get(live.id)!;
    const excerpt = excerptAround(headTest, placed.side, placed.line, placed.startLine)!;
    const anchorRow = excerpt.lines[excerpt.anchorEnd]!;
    expect(anchorRow.newNumber).toBe(1025);
    expect(anchorRow.text).toBe(rowText(headTest, "RIGHT", 1025));
    expect(anchorRow.text).toBe(commented(live));
  });

  it("an OUTDATED thread is never drawn at head's same-numbered line (which is unrelated text)", () => {
    const outdated = thread("PRRT_kwDODKw3uc6X3Vny"); // "As I'm checking the internals of `c.Hosts()`…"
    expect(outdated.isOutdated).toBe(true);
    expect(outdated.line).toBeNull();
    expect(outdated.originalLine).toBe(361);
    expect(commented(outdated)).toBe("\tfor _, host := range c.Hosts() {");
    const headConfig = diffs[`head:${CONFIG}`]!;
    // What purr used to render the thread under:
    expect(rowText(headConfig, "RIGHT", 361)).toBe(
      "// hostname gh is not otherwise logged in to. Callers that resolve credentials",
    );
    // Its original commit was rewritten out of the PR (a force-push), so it
    // has no blob purr could show it on — unplaced, and the inbox shows
    // GitHub's snippet instead.
    expect(session.commits.some((c) => c.oid === outdated.originalCommit)).toBe(false);
    expect(anchorSource(outdated, session)).toBeNull();
    const result = place([outdated], "head", headConfig);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced.map((t) => t.id)).toEqual([outdated.id]);
    expect(parseDiffHunk(outdated.diffHunk).length).toBeGreaterThan(1);
  });

  it("a live thread whose ORIGINAL line differs from its head line lands on the head line", () => {
    const moved = thread("PRRT_kwDODKw3uc6Y81WA"); // line 346 now, originalLine 334
    expect(moved.line).toBe(346);
    expect(moved.originalLine).toBe(334);
    const headConfig = diffs[`head:${CONFIG}`]!;
    const result = place([moved], "head", headConfig);
    expect(threadsAt(result.groups, "RIGHT", 346).map((t) => t.id)).toEqual([moved.id]);
    expect(rowText(headConfig, "RIGHT", 346)).toBe(commented(moved));
    expect(threadsAt(result.groups, "RIGHT", 334)).toEqual([]);
  });
});
