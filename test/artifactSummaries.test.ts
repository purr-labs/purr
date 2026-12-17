import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactFingerprint, listedArtifact } from "../src/artifacts/identity.ts";
import {
  relationOf,
  summarize as summarizeListed,
  type RelationContext,
} from "../src/artifacts/summaries.ts";
import type { ProviderArtifact } from "../src/providers/operations.ts";

/** Summaries of lists as the service loads them: each version without its body. */
const summarize = (
  selected: readonly ProviderArtifact[] | null,
  newest: readonly ProviderArtifact[],
  ctx: RelationContext,
) =>
  summarizeListed(
    selected === null ? null : { items: selected.map(listedArtifact), truncated: false },
    newest.map(listedArtifact),
    ctx,
  );

const C1 = "198e71ce2327f6a36b6701f9bce1c1206907bf0f";
const C2 = "c1f7f3f9ac1ef40d0c2f05e0f874bd1bf2ea7480";
const C3 = "2c64f7feefb6ede471694910256e9c62cff037ca";
const HEAD = "0ef5e5ff238c9648b3ad918aaecf7413dc0ea07e";
const SESSION = [C1, C2, C3, HEAD];

const art = (
  number: number | null,
  commitOid: string | null,
  extra: Partial<ProviderArtifact> = {},
): ProviderArtifact => ({
  id: `art-${number}`,
  number,
  format: "markdown",
  name: `Artifact ${number}`,
  body: `body ${number} @ ${commitOid}`,
  commitOid,
  creator: { login: "dev", isBot: false },
  updatedBy: { login: "dev", isBot: false },
  createdAt: "2026-12-15T00:00:00Z",
  updatedAt: "2026-12-15T01:00:00Z",
  webUrl: null,
  ...extra,
});

// §11: newest version of each artifact (the `all` list).
const NEWEST = [
  art(1, HEAD),
  art(2, null),
  art(3, HEAD),
  art(4, HEAD),
  art(5, C1),
  art(6, HEAD),
  art(7, HEAD),
  art(8, HEAD),
  art(9, HEAD),
];
const at = (n: number, c: string | null) => art(n, c);

const ctx = (commit: string, over: Partial<RelationContext> = {}): RelationContext => ({
  commit,
  displayedHead: HEAD,
  sessionCommits: SESSION,
  commitsComplete: true,
  upstreamHead: null,
  ...over,
});

const byNumber = (list: ReturnType<typeof summarize>, n: number) => {
  const s = list.find((x) => x.number === n);
  if (!s) throw new Error(`no artifact ${n}`);
  return s;
};

void test("relationOf: a revision equal to the upstream head is newer-upstream", () => {
  const up = "f".repeat(40);
  assert.deepEqual(relationOf(up, ctx(HEAD, { upstreamHead: up })), {
    relation: "newer-upstream",
    commitsBehind: null,
  });
});

void test("relationOf: revision outside an incomplete commit list is unknown-commit, never newer-upstream", () => {
  const stranger = "a".repeat(40);
  const partial = ctx(HEAD, {
    sessionCommits: [HEAD],
    commitsComplete: false,
    upstreamHead: "b".repeat(40),
  });
  assert.deepEqual(relationOf(stranger, partial), {
    relation: "unknown-commit",
    commitsBehind: null,
  });
  // Even when the commit list is complete, an unknown non-upstream oid is unknown-commit.
  assert.deepEqual(relationOf(stranger, ctx(HEAD)), {
    relation: "unknown-commit",
    commitsBehind: null,
  });
});

void test("relationOf: older C: an artifact at a later session commit is other-commit with null count", () => {
  assert.deepEqual(relationOf(HEAD, ctx(C2)), { relation: "other-commit", commitsBehind: null });
});

void test("relationOf: null revision is pr-wide; the commit itself is this-commit", () => {
  assert.deepEqual(relationOf(null, ctx(HEAD)), { relation: "pr-wide", commitsBehind: null });
  assert.deepEqual(relationOf(HEAD, ctx(HEAD)), { relation: "this-commit", commitsBehind: null });
});

void test("relationOf: this-commit at an older C counts how far C is behind the displayed head", () => {
  assert.deepEqual(relationOf(C2, ctx(C2)), { relation: "this-commit", commitsBehind: 2 });
  assert.deepEqual(relationOf(C3, ctx(C3)), { relation: "this-commit", commitsBehind: 1 });
  // C missing from an incomplete commit list: the count is unknown.
  assert.deepEqual(relationOf(C2, ctx(C2, { sessionCommits: [HEAD], commitsComplete: false })), {
    relation: "this-commit",
    commitsBehind: null,
  });
});

void test("summarize: C = 198e71c: 4 and 5 this-commit; 2 pr-wide; 1,3,6–9 selected null", () => {
  const selected = [at(2, null), at(4, C1), at(5, C1)];
  const out = summarize(selected, NEWEST, ctx(C1));
  assert.equal(byNumber(out, 4).selected?.relation, "this-commit");
  assert.equal(byNumber(out, 5).selected?.relation, "this-commit");
  assert.equal(byNumber(out, 2).selected?.relation, "pr-wide");
  for (const n of [1, 3, 6, 7, 8, 9]) assert.equal(byNumber(out, n).selected, null);
  // 4's newest is at head, which is later than C: other-commit with no count.
  assert.equal(byNumber(out, 4).newest.relation, "other-commit");
  assert.equal(byNumber(out, 4).newest.commitsBehind, null);
  assert.equal(byNumber(out, 4).newest.revision, HEAD);
});

void test("summarize: C = head: 5 other-commit, 3 commits behind; 1 this-commit", () => {
  const selected = [
    at(1, HEAD),
    at(2, null),
    at(3, HEAD),
    at(4, HEAD),
    at(6, HEAD),
    at(7, HEAD),
    at(8, HEAD),
    at(9, HEAD),
  ];
  const out = summarize(selected, NEWEST, ctx(HEAD));
  assert.equal(byNumber(out, 1).selected?.relation, "this-commit");
  const five = byNumber(out, 5);
  assert.equal(five.selected, null);
  assert.equal(five.newest.relation, "other-commit");
  assert.equal(five.newest.commitsBehind, 3);
});

void test("summarize: C = c1f7f3f: 3 this-commit; 4 selected null with newest at head", () => {
  const out = summarize([at(2, null), at(3, C2)], NEWEST, ctx(C2));
  assert.equal(byNumber(out, 3).selected?.relation, "this-commit");
  const four = byNumber(out, 4);
  assert.equal(four.selected, null);
  assert.equal(four.newest.revision, HEAD);
});

void test("summarize: discovery: selected null everywhere; sorted by number, nulls last", () => {
  const shuffled = [art(null, null, { id: "z" }), NEWEST[4]!, NEWEST[0]!, NEWEST[2]!];
  const out = summarize(null, shuffled, ctx(HEAD));
  assert.deepEqual(
    out.map((s) => s.number),
    [1, 3, 5, null],
  );
  assert.equal(
    out.every((s) => s.selected === null),
    true,
  );
});

void test("summarize: key is the provider id; size is the UTF-8 byte length; fingerprint per version", () => {
  const a = art(9, HEAD, { body: "Résumé 東京" });
  const out = summarize(null, [a], ctx(HEAD));
  const s = out[0]!;
  assert.equal(s.key, a.id);
  assert.equal(s.newest.size, Buffer.byteLength("Résumé 東京"));
  assert.notEqual(s.newest.size, "Résumé 東京".length);
  assert.equal(s.newest.fingerprint, artifactFingerprint(a));
  assert.equal(s.newest.title, a.name);
  assert.deepEqual(s.newest.createdBy, a.creator);
  assert.deepEqual(s.newest.updatedBy, a.updatedBy);
});

void test("summarize: selected present but missing from newest (race) uses selected as newest", () => {
  const sel = art(4, C1);
  const out = summarize([sel], [], ctx(C1));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.selected?.fingerprint, artifactFingerprint(sel));
  assert.equal(out[0]!.newest.fingerprint, artifactFingerprint(sel));
});

void test("relationOf: while the commit list is incomplete, the upstream head outside it is unknown-commit", () => {
  // A force push back to an older commit, or a session commit past the first page: the poller's
  // head is not provably newer than anything the session has, so it is not "a newer push".
  const up = "b".repeat(40);
  const partial = ctx(C2, { sessionCommits: [C1, C2], commitsComplete: false, upstreamHead: up });
  assert.deepEqual(relationOf(up, partial), { relation: "unknown-commit", commitsBehind: null });
  // Once the list is complete, the same oid outside it is the newer push.
  assert.deepEqual(relationOf(up, { ...partial, sessionCommits: SESSION, commitsComplete: true }), {
    relation: "newer-upstream",
    commitsBehind: null,
  });
});

void test("relationOf: the displayed head is a session commit even past an incomplete commit list's first page", () => {
  // Paging loads the oldest commits first: the head is the one most often still missing. A version
  // at the head, judged from an older C, is a later session commit, never "a newer push".
  const partial = ctx(C2, { sessionCommits: [C1, C2], commitsComplete: false, upstreamHead: HEAD });
  assert.deepEqual(relationOf(HEAD, partial), { relation: "other-commit", commitsBehind: null });
  assert.deepEqual(relationOf(C1, partial), { relation: "other-commit", commitsBehind: 1 });
});

void test("summarize: a newest list older than C's list never offers an older version as the latest", () => {
  // Two list generations: `all` read (and cached) at v1, then v2 published for C, then C's list read.
  const v1 = art(4, C1, { body: "v1", updatedAt: "2026-12-15T01:00:00Z" });
  const v2 = art(4, C1, { body: "v2", updatedAt: "2026-12-15T02:00:00Z" });
  const [s] = summarize([v2], [v1], ctx(C1));
  assert.equal(s!.selected?.fingerprint, artifactFingerprint(v2));
  assert.equal(s!.newest.fingerprint, artifactFingerprint(v2));
  // A genuinely newer `all` version (at another commit) still wins.
  const v3 = art(4, HEAD, { body: "v3", updatedAt: "2026-12-15T03:00:00Z" });
  const [t] = summarize([v2], [v3], ctx(C1));
  assert.equal(t!.newest.fingerprint, artifactFingerprint(v3));
});

void test("summarize: C's list cut short says nothing about an artifact it does not hold", () => {
  const out = summarizeListed(
    { items: [at(4, C1)].map(listedArtifact), truncated: true },
    NEWEST.map(listedArtifact),
    ctx(C1),
  );
  // Held: known. Not held, the list incomplete: unknown, not "no version for this commit".
  assert.equal(byNumber(out, 4).selectedKnown, true);
  assert.equal(byNumber(out, 1).selected, null);
  assert.equal(byNumber(out, 1).selectedKnown, false);
  // The list complete: an artifact it doesn't hold has no version for C.
  const whole = summarize([at(4, C1)], NEWEST, ctx(C1));
  assert.equal(byNumber(whole, 1).selectedKnown, true);
  // Discovery reads no commit list: nothing is known of C's versions.
  assert.equal(byNumber(summarize(null, NEWEST, ctx(HEAD)), 1).selectedKnown, false);
});

void test("summarize: a version's commit is selectable only when the session's loaded commit list holds it", () => {
  // Paging incomplete, C2 selected: a version at the displayed head is `other-commit` (the head is a
  // session commit), but the loaded list lacks it, so its commit scope can't be served yet.
  const partial = ctx(C2, { sessionCommits: [C1, C2], commitsComplete: false });
  const out = summarize([at(4, C2), at(5, C1)], NEWEST, partial);
  assert.equal(byNumber(out, 1).newest.relation, "other-commit");
  assert.equal(byNumber(out, 1).newest.selectable, false);
  assert.equal(byNumber(out, 5).selected?.selectable, true);
  assert.equal(byNumber(out, 4).selected?.selectable, true);
  // A PR-wide version has no commit to select.
  assert.equal(byNumber(out, 2).newest.selectable, false);
  // Paging complete: the head is loaded, so it is selectable.
  const whole = summarize([at(4, C2)], NEWEST, ctx(C2));
  assert.equal(byNumber(whole, 1).newest.selectable, true);
  // An upstream or unknown commit is never selectable.
  const up = "f".repeat(40);
  const upstream = summarize(
    null,
    [art(1, up), art(3, "a".repeat(40))],
    ctx(HEAD, { upstreamHead: up }),
  );
  assert.equal(byNumber(upstream, 1).newest.relation, "newer-upstream");
  assert.equal(byNumber(upstream, 1).newest.selectable, false);
  assert.equal(byNumber(upstream, 3).newest.selectable, false);
});
