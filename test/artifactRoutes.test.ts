// The PR artifact routes (spec §5.3): lists pinned to the displayed review's commit, never the
// live head (§5.2), conditional re-reads, one version's content by fingerprint, and the error
// states that must not look alike (§5.8).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  ARTIFACT_VERSION_GONE_CODE,
  ARTIFACTS_UNAVAILABLE_CODE,
  MAX_ARTIFACT_BODY_BYTES,
  type ArtifactContentPayload,
  type ArtifactsPayload,
} from "@purr/api-types";
import { artifactFingerprint } from "../src/artifacts/identity.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { mapArtifact } from "../src/providers/github/artifacts.ts";
import { pollerOf } from "../src/server.ts";
import type { FakeGitHub } from "./helpers/fakeGitHub.ts";
import type { FakeAnswer, FakeRecordedRequest } from "./helpers/fakeGitHubEngine.ts";
import {
  answerBuildAs,
  hubot,
  startTwoIdentities,
  startWith,
  statusAnswer,
} from "./helpers/multiAccountServer.ts";

const LIST = "repos/octo/smoke/pulls/1/artifacts";
const MOVED = "f".repeat(40);

/** What the fake GitHub serves on the artifacts endpoints; tests change it between reads. */
interface Upstream {
  /** Each `commit_oid` selection's items, or an HTTP status to fail with. */
  lists: Record<string, readonly unknown[] | number>;
  /** Each artifact number's history versions (newest first), or a status to fail with. */
  history?: Record<number, readonly unknown[] | number>;
  /** Pages past the first answer `Link: rel=next` up to this page, then fail with 404. */
  pagesThen404?: number;
  /** Bumped when the content changes: part of every page's etag. */
  rev: number;
}

const wire = (over: Record<string, unknown> = {}) => ({
  id: 77,
  number: 4,
  type: "generic",
  name: "Review guide",
  body: "# Guide",
  commit_oid: null,
  creator: { login: "octocat", type: "User" },
  updated_by_actor: { login: "github-actions[bot]", type: "Bot" },
  created_at: "2026-12-15T19:40:00Z",
  updated_at: "2026-12-15T19:44:36Z",
  ...over,
});

/** The history version a list item is, numbered `version`. */
const versionOf = (item: ReturnType<typeof wire>, version: number) => ({
  version,
  name: item.name,
  body: item.body,
  commit_oid: item.commit_oid,
  created_at: item.updated_at,
  actor: item.updated_by_actor,
});

const fingerprintOf = (item: ReturnType<typeof wire>): string =>
  artifactFingerprint(mapArtifact(item, "https://github.com", "octo/smoke", 1)!);

const byText = (a: string | undefined, b: string | undefined): number =>
  (a ?? "").localeCompare(b ?? "");

const listRequests = (gh: FakeGitHub): FakeRecordedRequest[] =>
  gh.requests().filter((r) => r.path.endsWith("/pulls/1/artifacts"));

const serveArtifacts = (gh: FakeGitHub, up: Upstream): void => {
  gh.respondAlways(LIST, (req): FakeAnswer => {
    const history = /\/artifacts\/(\d+)$/.exec(req.path);
    if (history) {
      const versions = up.history?.[Number(history[1])] ?? [];
      if (typeof versions === "number") return { status: versions, body: { message: "Gone" } };
      return { status: 200, body: { artifact: {}, versions, has_next_page: false } };
    }
    const selection = req.query?.commit_oid ?? "";
    const page = Number(req.query?.page ?? "1");
    if (up.pagesThen404 !== undefined) {
      if (page > up.pagesThen404) return { status: 404, body: { message: "Not Found" } };
      return {
        status: 200,
        headers: { link: `<https://api.github.com/x?page=${page + 1}>; rel="next"` },
        body: [wire({ id: 100 + page, number: page, body: `page ${page}` })],
      };
    }
    const items = up.lists[selection] ?? [];
    if (typeof items === "number") return { status: items, body: { message: "Not Found" } };
    const etag = `"${selection}-${page}-${up.rev}"`;
    if (req.headers?.["If-None-Match"] === etag) return { status: 304, headers: { etag } };
    return { status: 200, headers: { etag }, body: items };
  });
};

const read = async <T>(res: Response, status = 200): Promise<T> => {
  const text = await res.text();
  assert.equal(res.status, status, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the server's own JSON answer
  return JSON.parse(text) as T;
};

const start = async (t: TestContext, up: Upstream) => {
  const s = await startWith(t, "purr-artifacts-", {});
  serveArtifacts(s.gh, up);
  // Content is a scoped read, served on the PR's binding: the tab's first request binds it.
  await read(await fetch(`${s.pr}/acting`));
  return s;
};

void test("GET artifacts?scope=head asks for commit_oid=<session head>, never omits it", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const head = s.head.oid;
  const item = wire({ commit_oid: head });
  up.lists = { [head]: [item], all: [item] };

  const payload = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts?scope=head`));

  const asked = listRequests(s.gh).map((r) => r.query?.commit_oid);
  assert.deepEqual(asked.toSorted(byText), [head, "all"].toSorted(byText));
  assert.equal(payload.commit, head);
  assert.equal(payload.displayedHead, head);
  assert.equal(payload.artifacts.length, 1);
  assert.equal(payload.artifacts[0]!.selected?.relation, "this-commit");
  assert.equal(payload.artifacts[0]!.selected?.fingerprint, fingerprintOf(item));
  // Summaries carry no bodies.
  assert.ok(!JSON.stringify(payload).includes("# Guide"));
});

void test("push without refresh: list stays on the displayed head; the new version is newer-upstream", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const head = s.head.oid;
  const reviewed = wire({ commit_oid: head, body: "for the reviewed head" });
  const pushed = wire({
    commit_oid: MOVED,
    body: "for the push",
    updated_at: "2026-12-15T20:00:00Z",
  });
  up.lists = { [head]: [reviewed], [MOVED]: [pushed], all: [pushed] };
  // The session is open on `head`; then GitHub's head moves and the poller sees it.
  await read(await fetch(`${s.pr}/session`));
  await read(await fetch(`${s.pr}/status`));
  s.gh.respondAlways("PurrPullRequestStatus", statusAnswer(1, MOVED, "2026-12-15T20:00:00Z"));
  const poller = pollerOf(s.server)!;
  await poller.pollNow(s.ref);
  assert.equal(poller.upstreamHead(s.ref), MOVED);

  const payload = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts`));

  const asked = listRequests(s.gh).map((r) => r.query?.commit_oid);
  assert.ok(asked.includes(head), `asked ${asked.join(",")}`);
  assert.ok(!asked.includes(MOVED), "never asks for the live head's versions");
  assert.equal(payload.commit, head);
  assert.equal(payload.displayedHead, head);
  const [row] = payload.artifacts;
  assert.equal(row?.selected?.relation, "this-commit");
  assert.equal(row?.selected?.fingerprint, fingerprintOf(reviewed));
  assert.equal(row?.newest.relation, "newer-upstream");
  assert.equal(row?.newest.revision, MOVED);
});

void test("GET artifacts/newest asks for commit_oid=all", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const item = wire({ commit_oid: s.head.oid });
  up.lists = { all: [item] };

  const payload = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts/newest`));

  assert.deepEqual(
    listRequests(s.gh).map((r) => r.query?.commit_oid),
    ["all"],
  );
  assert.equal(payload.commit, s.head.oid);
  assert.equal(payload.artifacts[0]!.selected, null);
  assert.equal(payload.artifacts[0]!.newest.relation, "this-commit");
  assert.equal(payload.truncated, false);
});

void test("second poll sends If-None-Match per page and answers the same payload", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  up.lists = { all: [wire()] };

  const first = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts/newest`));
  // Past the list cache's 5 s join window: the next poll reads GitHub again.
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  const second = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts/newest`));

  const reads = listRequests(s.gh);
  assert.equal(reads.length, 2);
  assert.equal(reads[0]!.headers?.["If-None-Match"], undefined);
  assert.equal(reads[1]!.headers?.["If-None-Match"], `"all-1-0"`);
  assert.deepEqual(second, first);
});

void test("a list read while its account changes is not kept: the next read asks GitHub again", async (t) => {
  const s = await start(t, { lists: { all: [wire()] }, rev: 0 });
  await read(await fetch(`${s.pr}/session`));
  // The tab follows the account to its next user, as whom the PR is opened again.
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const newest = (): Promise<Response> => fetch(`${s.pr}/artifacts/newest`);
  const held = s.gh.respondWhenGated(LIST, { status: 200, body: [wire({ name: "Theirs" })] });

  const first = newest();
  await held.reached();
  const before = s.gh.account.generation();
  await s.gh.account.replaceUser("token_hubot", { id: hubot.userId, login: hubot.login });
  assert.notEqual(s.gh.account.generation(), before, "the account changed during the read");
  held.release();
  await (await first).text();

  const second = await read<ArtifactsPayload>(await newest());
  assert.equal(listRequests(s.gh).length, 2, "the second read is not answered from the first");
  assert.deepEqual(
    second.artifacts.map((artifact) => artifact.newest.title),
    ["Review guide"],
  );
});

void test("upstream 404 → 404 artifacts-unavailable; capability off → 404 unsupported", async (t) => {
  await t.test("upstream 404", async (st) => {
    const up: Upstream = { lists: { all: 404 }, rev: 0 };
    const s = await start(st, up);
    up.lists[s.head.oid] = 404;
    for (const tail of ["artifacts", "artifacts/newest"]) {
      const answer = await read<{ code?: string }>(await fetch(`${s.pr}/${tail}`), 404);
      assert.equal(answer.code, ARTIFACTS_UNAVAILABLE_CODE, tail);
    }
  });
  await t.test("capability off", async (st) => {
    const s = await startWith(
      st,
      "purr-artifacts-off-",
      {},
      { capabilities: () => ({ ...PROVIDER_COLUMNS.github, artifacts: false }) },
    );
    serveArtifacts(s.gh, { lists: { all: [wire()] }, rev: 0 });
    for (const tail of ["artifacts", "artifacts/newest", "artifacts/77/content?fingerprint=x"]) {
      const answer = await read<{ code?: string }>(await fetch(`${s.pr}/${tail}`), 404);
      assert.equal(answer.code, "unsupported", tail);
    }
    assert.equal(listRequests(s.gh).length, 0);
  });
});

void test("content: markdown body with version; html source + previewToken and no body field", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const md = wire({ commit_oid: s.head.oid });
  const html = wire({ id: 78, number: 5, type: "embedded_html", body: "<p>hi</p>" });
  up.lists = { all: [md, html], [s.head.oid]: [md] };
  up.history = {
    4: [versionOf(md, 3), versionOf(wire({ body: "older" }), 2)],
    5: [versionOf(html, 1)],
  };

  // Asked before any list read: the server reads the lists to find the fingerprint.
  const markdown = await read<ArtifactContentPayload>(
    await fetch(`${s.pr}/artifacts/77/content?fingerprint=${fingerprintOf(md)}`),
  );
  assert.deepEqual(markdown, {
    key: "77",
    fingerprint: fingerprintOf(md),
    version: 3,
    tooLarge: false,
    format: "markdown",
    body: "# Guide",
  });

  const preview = await read<ArtifactContentPayload & Record<string, unknown>>(
    await fetch(`${s.pr}/artifacts/78/content?fingerprint=${fingerprintOf(html)}`),
  );
  assert.equal(preview.format, "html");
  assert.equal(preview.version, 1);
  assert.equal(preview.source, "<p>hi</p>");
  assert.ok(typeof preview.previewToken === "string" && preview.previewToken.length > 0);
  assert.equal(Object.hasOwn(preview, "body"), false);
});

void test("content: an unreadable history answers version null, and is asked again next time", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const md = wire();
  up.lists = { all: [md], [s.head.oid]: [] };
  up.history = { 4: 404 };
  const url = `${s.pr}/artifacts/77/content?fingerprint=${fingerprintOf(md)}`;

  const first = await read<ArtifactContentPayload>(await fetch(url));
  assert.equal(first.version, null);
  assert.equal(first.format === "markdown" && first.body, "# Guide");

  // Not cached: once the history reads, the number is found.
  up.history = { 4: [versionOf(md, 2)] };
  const second = await read<ArtifactContentPayload>(await fetch(url));
  assert.equal(second.version, 2);
});

void test("content over 5 MB is tooLarge with null body", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const big = wire({ body: "x".repeat(MAX_ARTIFACT_BODY_BYTES + 1) });
  const bigHtml = wire({
    id: 78,
    number: 5,
    type: "embedded_html",
    body: "<p>" + "x".repeat(MAX_ARTIFACT_BODY_BYTES) + "</p>",
  });
  up.lists = { all: [big, bigHtml], [s.head.oid]: [] };

  const markdown = await read<ArtifactContentPayload>(
    await fetch(`${s.pr}/artifacts/77/content?fingerprint=${fingerprintOf(big)}`),
  );
  assert.equal(markdown.tooLarge, true);
  assert.equal(markdown.format === "markdown" && markdown.body, null);
  const html = await read<ArtifactContentPayload>(
    await fetch(`${s.pr}/artifacts/78/content?fingerprint=${fingerprintOf(bigHtml)}`),
  );
  assert.equal(html.tooLarge, true);
  assert.equal(html.format === "html" && html.source, null);
  assert.equal(html.format === "html" && html.previewToken, null);
});

void test("content for an evicted, re-published fingerprint answers 409 artifact-version-gone", async (t) => {
  const up: Upstream = { lists: {}, rev: 0 };
  const s = await start(t, up);
  const v1 = wire({ body: "v1" });
  const v2 = wire({ body: "v2", updated_at: "2026-12-15T20:00:00Z" });
  // GitHub now serves only v2; v1 is held nowhere on this server.
  up.lists = { all: [v2], [s.head.oid]: [v2] };

  const before = listRequests(s.gh).length;
  const gone = await read<{ code?: string }>(
    await fetch(`${s.pr}/artifacts/77/content?fingerprint=${fingerprintOf(v1)}`),
    409,
  );
  assert.equal(gone.code, ARTIFACT_VERSION_GONE_CODE);
  // It looked again before saying so: both lists were read.
  assert.deepEqual(
    listRequests(s.gh)
      .slice(before)
      .map((r) => r.query?.commit_oid)
      .toSorted(byText),
    [s.head.oid, "all"].toSorted(byText),
  );
  // v2 under another key is not artifact 78's.
  const elsewhere = await read<{ code?: string }>(
    await fetch(`${s.pr}/artifacts/78/content?fingerprint=${fingerprintOf(v2)}`),
    409,
  );
  assert.equal(elsewhere.code, ARTIFACT_VERSION_GONE_CODE);
});

void test("another PR's fingerprint answers exactly as an unknown one: 409 version gone", async (t) => {
  // PR 1 open as octocat; PR 2 (say, private) open as hubot. Both lists hold artifact 77.
  const s = await startTwoIdentities(t, "purr-artifacts-cross-");
  const mine = wire({ body: "# PR 1's guide" });
  const theirs = wire({ body: "# PR 2's private guide", updated_at: "2026-12-15T21:00:00Z" });
  s.gh.respondAlways("repos/octo/smoke/pulls/1/artifacts", (req): FakeAnswer => {
    if (/\/artifacts\/\d+$/.test(req.path)) {
      return { status: 200, body: { artifact: {}, versions: [], has_next_page: false } };
    }
    return { status: 200, body: [mine] };
  });
  s.gh.respondAlways("repos/octo/smoke/pulls/2/artifacts", (req): FakeAnswer => {
    if (/\/artifacts\/\d+$/.test(req.path)) {
      return { status: 200, body: { artifact: {}, versions: [], has_next_page: false } };
    }
    return { status: 200, body: [theirs] };
  });
  await read(await fetch(`${s.pr1}/acting`));
  await read(await fetch(`${s.pr2}/acting`));
  // PR 2's list is loaded: its version is in the store, and served through PR 2.
  await read<ArtifactsPayload>(await fetch(`${s.pr2}/artifacts?scope=head`));
  const fpTheirs = fingerprintOf(theirs);
  const throughOwn = await read<ArtifactContentPayload>(
    await fetch(`${s.pr2}/artifacts/77/content?fingerprint=${fpTheirs}`),
  );
  assert.equal(throughOwn.format === "markdown" && throughOwn.body, theirs.body);

  const cross = await fetch(`${s.pr1}/artifacts/77/content?fingerprint=${fpTheirs}`);
  const unknown = await fetch(`${s.pr1}/artifacts/77/content?fingerprint=${"u".repeat(22)}`);
  const crossText = await cross.text();
  assert.equal(cross.status, 409, crossText);
  assert.equal(unknown.status, cross.status);
  const crossBody: unknown = JSON.parse(crossText);
  assert.deepEqual(crossBody, JSON.parse(await unknown.text()));
  assert.deepEqual(
    crossBody,
    await read(await fetch(`${s.pr1}/artifacts/77/content?fingerprint=${"v".repeat(22)}`), 409),
  );
  assert.ok(crossText.includes(`"${ARTIFACT_VERSION_GONE_CODE}"`), crossText);
  assert.ok(!crossText.includes("private guide"), crossText);
});

void test("a bad fingerprint is 400", async (t) => {
  const up: Upstream = { lists: { all: [] }, rev: 0 };
  const s = await start(t, up);
  for (const query of ["", "?fingerprint=short", `?fingerprint=${"a".repeat(21)}%2F`]) {
    await read(await fetch(`${s.pr}/artifacts/77/content${query}`), 400);
  }
  assert.equal(listRequests(s.gh).length, 0);
});

void test("truncated travels in the payload", async (t) => {
  const up: Upstream = { lists: {}, pagesThen404: 2, rev: 0 };
  const s = await start(t, up);

  const payload = await read<ArtifactsPayload>(await fetch(`${s.pr}/artifacts/newest`));

  assert.equal(payload.truncated, true);
  assert.deepEqual(
    payload.artifacts.map((a) => a.key),
    ["101", "102"],
  );
});
