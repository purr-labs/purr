import { test } from "node:test";
import assert from "node:assert/strict";

import { ARTIFACT_VERSION_GONE_CODE, ARTIFACTS_UNAVAILABLE_CODE } from "@purr/api-types";
import { NO_CAPABILITIES, PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { githubChangeOperations } from "../src/providers/github/operations.ts";
import { mapArtifact, mapArtifactVersion } from "../src/providers/github/artifacts.ts";
import { ArtifactsUnavailableError, ArtifactVersionGoneError } from "../src/artifacts/errors.ts";
import { fakeGitHub } from "./helpers/fakeGitHub.ts";

const PATH = "repos/o/r/pulls/1/artifacts";
const OID = "198e71c0123456789abcdef0123456789abcdef0";
const WEB = "https://github.com";

const raw = (over: Record<string, unknown> = {}) => ({
  id: 77,
  number: 4,
  type: "embedded_html",
  name: "Visual diff",
  body: "<p>x</p>",
  commit_oid: OID,
  creator: { login: "octocat", type: "User" },
  updated_by_actor: { login: "github-actions[bot]", type: "Bot" },
  created_at: "2026-12-15T19:44:36Z",
  updated_at: "2026-12-15T19:45:00Z",
  ...over,
});

void test("list asks for commit_oid, per_page 100 and page", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(PATH, { status: 200, body: [] });

  await gh.github.pullArtifactsPage("o/r", 1, OID, 2, null);

  assert.deepEqual(gh.requests()[0]!.query, { commit_oid: OID, per_page: "100", page: "2" });
});

void test("types map: generic and plan → markdown, embedded_html, missing, unknown → unsupported", () => {
  const format = (type: unknown) =>
    mapArtifact(raw(type === undefined ? { type: undefined } : { type }), WEB, "o/r", 1)?.format;
  assert.equal(format("generic"), "markdown");
  // GitHub's frontend renders the undocumented `plan` type exactly like `generic`.
  assert.equal(format("plan"), "markdown");
  assert.equal(format("embedded_html"), "html");
  assert.equal(format(undefined), "markdown");
  assert.equal(format("spreadsheet"), "unsupported");
  // `link` is another undocumented type; it stays unsupported until a real one is seen.
  assert.equal(format("link"), "unsupported");
});

void test("fields map, ids are strings, the page URL is built from the profile's web host", () => {
  const item = mapArtifact(raw(), WEB, "o/r", 1)!;
  assert.equal(item.id, "77");
  assert.equal(item.number, 4);
  assert.equal(item.commitOid, OID);
  assert.deepEqual(item.creator, { login: "octocat", isBot: false });
  assert.deepEqual(item.updatedBy, { login: "github-actions[bot]", isBot: true });
  assert.equal(item.webUrl, "https://github.com/o/r/pull/1/artifacts/4");
});

void test("null creator and timestamps map to null", () => {
  const item = mapArtifact(
    raw({ creator: null, updated_by_actor: null, created_at: null, updated_at: null }),
    WEB,
    "o/r",
    1,
  )!;
  assert.equal(item.creator, null);
  assert.equal(item.updatedBy, null);
  assert.equal(item.createdAt, null);
  assert.equal(item.updatedAt, null);
});

void test("a malformed item is skipped, not thrown", (t) => {
  t.mock.method(console, "error", () => undefined);
  assert.equal(mapArtifact({ id: "nope" }, WEB, "o/r", 1), null);
  assert.equal(mapArtifact(raw({ body: 5 }), WEB, "o/r", 1), null);
});

void test("upstream 404 and 410 throw ArtifactsUnavailableError", async (t) => {
  for (const status of [404, 410]) {
    const gh = fakeGitHub(t);
    gh.respondAlways(PATH, { status, body: { message: "Not Found" } });
    await assert.rejects(
      () => gh.github.pullArtifactsPage("o/r", 1, "all", 1, null),
      (e: unknown) =>
        e instanceof ArtifactsUnavailableError && e.code === ARTIFACTS_UNAVAILABLE_CODE,
    );
    await assert.rejects(
      () => gh.github.pullArtifactHistoryPage("o/r", 1, 4, 1),
      ArtifactsUnavailableError,
    );
  }
});

void test("history page maps versions and has_next_page", async (t) => {
  const gh = fakeGitHub(t);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "o/r", number: 1 },
    PROVIDER_COLUMNS.github,
  );
  gh.respondWhen(`${PATH}/4`, {
    status: 200,
    body: {
      artifact: raw(),
      has_next_page: true,
      versions: [
        {
          version: 3,
          name: "Visual diff",
          body: "b3",
          commit_oid: null,
          created_at: "2026-12-15T19:44:36Z",
          actor: { login: "octocat", type: "User" },
        },
        {
          version: 2,
          name: "Visual diff",
          body: "b2",
          commit_oid: OID,
          created_at: null,
          actor: null,
        },
      ],
    },
  });

  const page = await ops.artifactHistoryPage(4, 2);

  assert.equal(page.hasNext, true);
  assert.deepEqual(
    page.versions.map((v) => [v.version, v.body, v.commitOid, v.author]),
    [
      [3, "b3", null, { login: "octocat", isBot: false }],
      [2, "b2", OID, null],
    ],
  );
  assert.deepEqual(gh.requests()[0]!.query, { per_page: "100", page: "2" });
  assert.equal(mapArtifactVersion({ version: "x" }), null);
});

void test("Link rel=next sets hasNext; absence clears it", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(PATH, {
    status: 200,
    headers: {
      link: `<https://evil.example/elsewhere?page=2>; rel="next", <https://api.github.com/x?page=9>; rel="last"`,
    },
    body: [raw()],
  });
  const first = await gh.github.pullArtifactsPage("o/r", 1, "all", 1, null);
  assert.equal(first.kind === "modified" && first.hasNext, true);
  // Paged by our own number on the fixed path, never by the header's URL.
  assert.equal(gh.requests().length, 1);
  assert.equal(gh.requests()[0]!.path, "/repos/o/r/pulls/1/artifacts");

  const gh2 = fakeGitHub(t);
  gh2.respondWhen(PATH, { status: 200, body: [raw()] });
  const last = await gh2.github.pullArtifactsPage("o/r", 1, "all", 1, null);
  assert.equal(last.kind === "modified" && last.hasNext, false);
});

void test("a 304 is not-modified with no hasNext", async (t) => {
  const gh = fakeGitHub(t);
  gh.respondWhen(PATH, { status: 304, headers: { etag: '"v1"' } });
  const result = await gh.github.pullArtifactsPage("o/r", 1, "all", 1, '"v1"');
  assert.equal(result.kind, "not-modified");
  assert.equal(gh.requests()[0]!.headers?.["If-None-Match"], '"v1"');
});

void test("adapter: selection becomes commit_oid; a commit must be 40-hex; capability required", async (t) => {
  const gh = fakeGitHub(t);
  const ops = githubChangeOperations(
    gh.github,
    { repo: "o/r", number: 1 },
    PROVIDER_COLUMNS.github,
  );
  gh.respondAlways(PATH, { status: 200, headers: { etag: '"e"' }, body: [raw()] });

  const all = await ops.artifactsPage("all", 1, null);
  const one = await ops.artifactsPage({ commit: OID }, 1, '"e"');
  assert.equal(gh.requests()[0]!.query!.commit_oid, "all");
  assert.equal(gh.requests()[1]!.query!.commit_oid, OID);
  assert.equal(all.kind === "page" && all.validator, '"e"');
  assert.equal(
    all.kind === "page" && all.items[0]!.webUrl,
    "https://github.com/o/r/pull/1/artifacts/4",
  );
  assert.equal(one.kind, "page");

  const before = gh.requests().length;
  await assert.rejects(() => ops.artifactsPage({ commit: "../../x?y=1" }, 1, null));
  await assert.rejects(() => ops.artifactsPage({ commit: OID.slice(0, 7) }, 1, null));
  assert.equal(gh.requests().length, before);

  const refused = githubChangeOperations(gh.github, { repo: "o/r", number: 1 }, NO_CAPABILITIES);
  await assert.rejects(() => refused.artifactsPage("all", 1, null));
  await assert.rejects(() => refused.artifactHistoryPage(4, 1));
  assert.equal(gh.requests().length, before);
});

void test("the error classes carry their codes", () => {
  assert.equal(new ArtifactVersionGoneError("x").code, ARTIFACT_VERSION_GONE_CODE);
  assert.equal(new ArtifactsUnavailableError("x").code, ARTIFACTS_UNAVAILABLE_CODE);
});
