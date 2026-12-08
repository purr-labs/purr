// A PR's scoped reads (its detached clone reads here; profiles, repo reads and assets beside
// them) are served by the PR's **existing** binding: never by resolving one. A PR with none is
// refused, and none is created; an answer carries the binding's identity and incarnation.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import {
  BINDING_INCARNATION_HEADER,
  MAX_ASSET_URLS,
  SERVED_IDENTITY_HEADER,
  type AssetUrlsPayload,
} from "@purr/api-types";
import { asHubot, eventually, hubot, ref2, startWith } from "./helpers/multiAccountServer.ts";

type Started = Awaited<ReturnType<typeof startWith>>;

const codeOf = async (response: Response): Promise<unknown> => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const body = (await response.json()) as { code?: unknown };
  return body.code;
};

/** The PR's two detached reads, at its head. */
const detached = (s: Started): string[] => [
  `${s.pr}/raw?path=file.txt&rev=${s.head.oid}`,
  `${s.pr}/line-history?path=file.txt&rev=${s.head.oid}&line=2&side=RIGHT`,
];

/** A window's presence: the PRs it shows a tab for. */
const show = async (s: Started, seq: number, prs: string[]): Promise<void> => {
  const res = await fetch(`${new URL(s.pr).origin}/api/presence`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ window: "w1", seq, prs }),
  });
  assert.equal(res.status, 200, await res.clone().text());
};

void test("a detached read of a PR with no binding is refused, and binds nothing", async (t) => {
  const s = await startWith(t, "purr-scoped-unbound-", {});
  const before = s.gh.requests().length;
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.equal(s.hook.identityOf(s.ref), undefined);
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
});

void test("a detached read after its PR's binding was evicted is refused, and none is made", async (t) => {
  const s = await startWith(t, "purr-scoped-evicted-", {});
  // Bound by its tab's acting read, with no session; then no window shows it: evicted.
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  assert.ok(s.hook.incarnationOf(s.ref));
  await show(s, 1, ["octo/smoke#1"]);
  await show(s, 2, []);
  assert.equal(s.hook.incarnationOf(s.ref), null);
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});

void test("a detached read is served by the PR's binding, stamped with its identity and incarnation", async (t) => {
  const s = await startWith(t, "purr-scoped-bound-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const live = s.hook.incarnationOf(s.ref);
  assert.ok(live);
  for (const url of detached(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get(SERVED_IDENTITY_HEADER), live.identity.userId);
    assert.equal(res.headers.get(BINDING_INCARNATION_HEADER), String(live.incarnation));
    await res.arrayBuffer();
  }
  // Naming another identity than the binding's: refused, and the binding stays.
  const named = await fetch(detached(s)[0]!, { headers: { "x-purr-identity": hubot.userId } });
  assert.equal(named.status, 409);
  assert.equal(await codeOf(named), "identity-changed");
  assert.equal(s.hook.incarnationOf(s.ref)?.incarnation, live.incarnation);
});

void test("a scoped read naming no change is refused, never read as global", async (t) => {
  const s = await startWith(t, "purr-scoped-missing-", {});
  const origin = new URL(s.pr).origin;
  const before = s.gh.requests().length;
  for (const path of [
    "/api/pr/user/octocat",
    "/api/pr//user/octocat",
    "/api/pr/%zz/user/octocat",
  ]) {
    const res = await fetch(`${origin}${path}`);
    assert.ok(res.status >= 400 && res.status < 500, `${path}: ${res.status}`);
  }
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});

/** GitHub's answer for `login`'s profile, naming who read it in its name. */
const profileAnswer = (login: string, readAs: string): string =>
  JSON.stringify({
    data: {
      user: {
        login,
        name: `read as ${readAs}`,
        bio: null,
        company: null,
        location: null,
        avatarUrl: "https://x/a.png",
      },
    },
  });

void test("a PR's hovercard is read as its binding's identity, and stamped with it", async (t) => {
  const s = await startWith(t, "purr-scoped-user-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  s.gh.respondWhen("user(login:$login)", profileAnswer("octocat", "hubot"), { as: hubot.login });
  const res = await fetch(`${s.pr}/user/octocat`);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await res.json()) as { name?: string }).name, "read as hubot");
  assert.equal(res.headers.get(SERVED_IDENTITY_HEADER), hubot.userId);
  assert.equal(
    res.headers.get(BINDING_INCARNATION_HEADER),
    String(s.hook.incarnationOf(s.ref)?.incarnation),
  );
  // A malformed login is the global route's 400.
  assert.equal((await fetch(`${s.pr}/user/%zz`)).status, 400);
});

void test("a hovercard read whose binding moves before it answers is refused, never shown", async (t) => {
  const s = await startWith(t, "purr-scoped-user-moved-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const read = s.gh.respondWhenGated("user(login:$login)", profileAnswer("octocat", "hubot"), {
    as: hubot.login,
  });
  const reading = fetch(`${s.pr}/user/octocat`);
  await read.reached();
  const admitted = s.hook.incarnationOf(s.ref)?.incarnation;
  await s.hook.rebind(s.ref, { userId: "U_octocat" });
  assert.notEqual(s.hook.incarnationOf(s.ref)?.incarnation, admitted);
  read.release();
  const res = await reading;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "binding-gone");
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const ATTACHMENT = "https://github.com/user-attachments/assets/0d1f3c2a-image";

/**
 * GitHub's attachment host, faked: answers `ATTACHMENT` with a PNG once `gate` settles, and
 * records what it was asked with. Every other request reaches the network as usual.
 */
const fakeAttachmentHost = (t: TestContext, gate: Promise<void> = Promise.resolve()) => {
  const asked: { authorization: string | null }[] = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url !== ATTACHMENT) return original(input, init);
    asked.push({ authorization: new Headers(init?.headers).get("authorization") });
    await gate;
    return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
  });
  return asked;
};

/** The binding incarnation `response` was read under. */
const incarnationOf = (response: Response): number => {
  const header = response.headers.get(BINDING_INCARNATION_HEADER);
  assert.ok(header, "the answer names its binding incarnation");
  return Number(header);
};

const mint = (s: Started, incarnation: number, urls: string[]): Promise<Response> =>
  fetch(`${s.pr}/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ incarnation, urls }),
  });

/** The URL `ATTACHMENT` is read through, minted under `incarnation`. */
const minted = async (s: Started, incarnation: number): Promise<string> => {
  const res = await mint(s, incarnation, [ATTACHMENT]);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const [url] = ((await res.json()) as AssetUrlsPayload).urls;
  assert.ok(url);
  return `${new URL(s.pr).origin}${url}`;
};

void test("a PR's asset is read through a URL minted for its binding, and revalidated on reuse", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-", {});
  const asked = fakeAttachmentHost(t);
  const session = await fetch(`${s.pr}/session`);
  assert.equal(session.status, 200);
  const incarnation = incarnationOf(session);
  // Only what the asset policy reads is minted.
  const res = await mint(s, incarnation, [
    ATTACHMENT,
    "https://evil.example/x.png",
    "http://github.com/user-attachments/assets/x",
    "https://api.github.com/user",
    "not a url",
  ]);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const { urls } = (await res.json()) as AssetUrlsPayload;
  assert.equal(urls.length, 5);
  assert.match(urls[0] ?? "", /^\/api\/pr\/octo\/smoke\/1\/asset\//);
  assert.deepEqual(urls.slice(1), [null, null, null, null]);

  const url = `${new URL(s.pr).origin}${urls[0]}`;
  const read = await fetch(url);
  assert.equal(read.status, 200, await read.clone().text());
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), PNG);
  assert.equal(read.headers.get("cache-control"), "private, no-cache");
  assert.equal(read.headers.get(BINDING_INCARNATION_HEADER), String(incarnation));
  const etag = read.headers.get("etag");
  assert.ok(etag);
  // The attachment host is asked with the binding's token.
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.authorization, "Bearer token_octocat");
  // Reused: revalidated through the binding check, unchanged, and not read again.
  const again = await fetch(url, { headers: { "if-none-match": etag } });
  assert.equal(again.status, 304);
  assert.equal(asked.length, 1);
  // A token altered, or minted for another PR, names nothing.
  assert.equal((await fetch(`${url}x`)).status, 404);
  const other = url.replace("/octo/smoke/1/", "/octo/smoke/2/");
  assert.notEqual(other, url);
  await s.hook.rebind(ref2, { userId: "U_octocat" });
  assert.equal((await fetch(other)).status, 404);
});

void test("content read as one identity is not minted, nor its asset read, once the PR is bound to another", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-rebind-", { others: [hubot] });
  const asked = fakeAttachmentHost(t);
  const session = await fetch(`${s.pr}/session`);
  const asOctocat = incarnationOf(session);
  const url = await minted(s, asOctocat);
  const etag = (await fetch(url)).headers.get("etag");
  assert.ok(etag);
  assert.equal(asked.length, 1);

  await s.hook.rebind(s.ref, asHubot);
  // Minting with the incarnation octocat's content was read under: refused.
  const late = await mint(s, asOctocat, [ATTACHMENT]);
  assert.equal(late.status, 409, await late.clone().text());
  assert.equal(await codeOf(late), "binding-gone");
  // The old URL: refused at entry, and on revalidation.
  for (const init of [{}, { headers: { "if-none-match": etag } }]) {
    const res = await fetch(url, init);
    assert.equal(res.status, 409);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.equal(asked.length, 1, "the attachment host is not asked again");
  // Hubot's own content mints and reads as hubot.
  const live = s.hook.incarnationOf(s.ref);
  assert.ok(live);
  const fresh = await minted(s, live.incarnation);
  const read = await fetch(fresh);
  assert.equal(read.status, 200, await read.clone().text());
  assert.equal(asked.at(-1)?.authorization, "Bearer token_hubot");
});

void test("an asset whose binding ends before its bytes are written is refused", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-ended-", { others: [hubot] });
  let upstream!: () => void;
  const asked = fakeAttachmentHost(
    t,
    new Promise<void>((done) => {
      upstream = done;
    }),
  );
  const url = await minted(s, incarnationOf(await fetch(`${s.pr}/session`)));
  const reading = fetch(url);
  await eventually(() => asked.length === 1, "the attachment host to be asked");
  await s.hook.rebind(s.ref, asHubot);
  upstream();
  const res = await reading;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "binding-gone");
});

void test("an evicted binding refuses minting and redemption alike, and none is made", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-evicted-", {});
  const asked = fakeAttachmentHost(t);
  // Bound by its tab's acting read, with no session.
  const acting = await fetch(`${s.pr}/acting`);
  assert.equal(acting.status, 200);
  const incarnation = incarnationOf(acting);
  const url = await minted(s, incarnation);
  await show(s, 1, ["octo/smoke#1"]);
  await show(s, 2, []);
  assert.equal(s.hook.incarnationOf(s.ref), null);
  // Before redemption, and before minting.
  for (const res of [await fetch(url), await mint(s, incarnation, [ATTACHMENT])]) {
    assert.equal(res.status, 409);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.equal(asked.length, 0);
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});

void test("minting takes a bounded batch", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-cap-", {});
  const incarnation = incarnationOf(await fetch(`${s.pr}/session`));
  const res = await mint(
    s,
    incarnation,
    Array.from({ length: MAX_ASSET_URLS + 1 }, () => ATTACHMENT),
  );
  assert.equal(res.status, 400);
  assert.equal((await mint(s, incarnation, [ATTACHMENT])).status, 200);
});

/** The PR's repo reads, as the scoped route spells them: a blob, a raw file, a commit, a line. */
const repoReads = (s: Started): string[] => {
  const repo = `${s.pr}/repo/octo/smoke`;
  return [
    `${repo}/blob?path=file.txt&rev=${s.head.oid}`,
    `${repo}/raw?path=file.txt&rev=${s.head.oid}`,
    `${repo}/commits/${s.head.oid}`,
    `${repo}/line-history?path=file.txt&rev=${s.head.oid}&line=2&side=RIGHT`,
  ];
};

void test("a PR's repo reads run in its session's clone, as its binding's identity", async (t) => {
  const s = await startWith(t, "purr-scoped-repo-", {});
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const live = s.hook.incarnationOf(s.ref);
  assert.ok(live);
  for (const url of repoReads(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 200, `${url}: ${await res.clone().text()}`);
    assert.equal(res.headers.get(BINDING_INCARNATION_HEADER), String(live.incarnation));
    await res.arrayBuffer();
  }
  const [blob] = repoReads(s);
  assert.ok(blob);
  const read = await (await fetch(blob)).json();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal((read as { content?: string }).content, "line1\nline2\n");
  // Another repository is never read through the PR, before any clone is opened for it.
  const other = await fetch(`${s.pr}/repo/octo/other/blob?path=file.txt&rev=${s.head.oid}`);
  assert.equal(other.status, 400);
  assert.equal(await codeOf(other), "repo-mismatch");
});

void test("a PR's repo reads after its binding was evicted are refused, and none is made", async (t) => {
  const s = await startWith(t, "purr-scoped-repo-evicted-", {});
  assert.equal((await fetch(`${s.pr}/acting`)).status, 200);
  await show(s, 1, ["octo/smoke#1"]);
  await show(s, 2, []);
  assert.equal(s.hook.incarnationOf(s.ref), null);
  for (const url of repoReads(s)) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
});
