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
import { setActive, withoutIdentity } from "../src/account/settings.ts";
import { builtIdentityKey } from "./helpers/builtKeys.ts";
import {
  answerBuildAs,
  asHubot,
  eventually,
  hubot,
  ref2,
  startWith,
} from "./helpers/multiAccountServer.ts";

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
    assert.equal(
      res.headers.get(SERVED_IDENTITY_HEADER),
      builtIdentityKey("github.com", live.identity.userId),
    );
    assert.equal(res.headers.get(BINDING_INCARNATION_HEADER), live.incarnation);
    await res.arrayBuffer();
  }
  // Naming another identity than the binding's: refused, and the binding stays.
  const named = await fetch(detached(s)[0]!, {
    headers: { "x-purr-identity": builtIdentityKey("github.com", hubot.userId) },
  });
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
  assert.equal(
    res.headers.get(SERVED_IDENTITY_HEADER),
    builtIdentityKey("github.com", hubot.userId),
  );
  assert.equal(
    res.headers.get(BINDING_INCARNATION_HEADER),
    s.hook.incarnationOf(s.ref)?.incarnation,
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
const incarnationOf = (response: Response): string => {
  const header = response.headers.get(BINDING_INCARNATION_HEADER);
  assert.ok(header, "the answer names its binding incarnation");
  return header;
};

const mint = (s: Started, incarnation: string, urls: string[]): Promise<Response> =>
  fetch(`${s.pr}/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ incarnation, urls }),
  });

/** The URL `ATTACHMENT` is read through, minted under `incarnation`. */
const minted = async (s: Started, incarnation: string): Promise<string> => {
  const res = await mint(s, incarnation, [ATTACHMENT]);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const [entry] = ((await res.json()) as AssetUrlsPayload).urls;
  assert.equal(entry?.kind, "minted");
  return `${new URL(s.pr).origin}${entry.url}`;
};

void test("a PR's asset is read through a URL minted for its binding, and asked for again on reuse", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-", {});
  const asked = fakeAttachmentHost(t);
  const session = await fetch(`${s.pr}/session`);
  assert.equal(session.status, 200);
  const incarnation = incarnationOf(session);
  const ownOrigin = new URL(s.pr).origin;
  // Each URL gets one disposition: minted for an asset, held (for the reader's Load) for another
  // origin's http(s) URL, blocked for purr's own origin (legacy proxy included), non-http(s)
  // schemes and bad URLs.
  const res = await mint(s, incarnation, [
    ATTACHMENT,
    "https://evil.example/x.png",
    "http://github.com/user-attachments/assets/x",
    "https://api.github.com/user",
    "not a url",
    `${ownOrigin}/api/asset-proxy?url=${encodeURIComponent(ATTACHMENT)}`,
    `${ownOrigin}/api/session`,
    "javascript:alert(1)",
  ]);
  assert.equal(res.status, 200, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const { urls } = (await res.json()) as AssetUrlsPayload;
  assert.equal(urls.length, 8);
  assert.equal(urls[0]?.kind, "minted");
  assert.ok(urls[0].url.startsWith(`${new URL(s.pr).pathname}/asset/`), urls[0].url);
  assert.deepEqual(urls.slice(1), [
    { kind: "held", host: "evil.example" },
    { kind: "held", host: "github.com" },
    { kind: "held", host: "api.github.com" },
    { kind: "blocked" },
    { kind: "blocked" },
    { kind: "blocked" },
    { kind: "blocked" },
  ]);

  const url = `${ownOrigin}${urls[0].url}`;
  const read = await fetch(url);
  assert.equal(read.status, 200, await read.clone().text());
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), PNG);
  assert.equal(read.headers.get("cache-control"), "private, no-store");
  assert.equal(read.headers.get(BINDING_INCARNATION_HEADER), incarnation);
  // Nothing stands in for whether the bytes behind the URL changed: no validator, no `304`.
  assert.equal(read.headers.get("etag"), null);
  // The attachment host is asked with the binding's token.
  assert.equal(asked.length, 1);
  assert.equal(asked[0]?.authorization, "Bearer token_octocat");
  // Reused, even naming a tag: read again from the attachment host, never answered `304`.
  const again = await fetch(url, { headers: { "if-none-match": '"any"' } });
  assert.equal(again.status, 200);
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), PNG);
  assert.equal(asked.length, 2);
  // A token altered, or minted for another PR, names nothing.
  assert.equal((await fetch(`${url}x`)).status, 404);
  const other = url.replace(encodeURIComponent("octo/smoke#1"), encodeURIComponent("octo/smoke#2"));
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
  assert.equal((await fetch(url)).status, 200);
  assert.equal(asked.length, 1);

  await s.hook.rebind(s.ref, asHubot);
  // Minting with the incarnation octocat's content was read under: refused.
  const late = await mint(s, asOctocat, [ATTACHMENT]);
  assert.equal(late.status, 409, await late.clone().text());
  assert.equal(await codeOf(late), "binding-gone");
  // The old URL: refused at entry.
  const res = await fetch(url);
  assert.equal(res.status, 409);
  assert.equal(await codeOf(res), "binding-gone");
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
    assert.equal(res.headers.get(BINDING_INCARNATION_HEADER), live.incarnation);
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

void test("a scoped read is refused once its binding's context serves another user", async (t) => {
  const s = await startWith(t, "purr-scoped-default-moved-", { others: [hubot] });
  s.gh.respondAlways("user(login:$login)", (request) =>
    profileAnswer("monalisa", request.login ?? "nobody"),
  );
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const live = s.hook.incarnationOf(s.ref);
  assert.ok(live);
  assert.equal(live.ctx, s.identities.default);
  const before = await fetch(`${s.pr}/user/monalisa`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await before.json()) as { name?: string }).name, "read as octocat");
  // octocat signs out: the default's account serves hubot now, and the binding read as
  // octocat has ended.
  await s.identities.default.account.signOut();
  assert.equal(s.identities.default.account.storedUserId(), hubot.userId);
  for (const url of [...detached(s), `${s.pr}/user/monalisa`]) {
    const res = await fetch(url);
    assert.equal(res.status, 409, `${url}: ${await res.clone().text()}`);
    assert.equal(await codeOf(res), "binding-gone");
  }
  // A PR bound to hubot is served by the default now: its hovercard is read as hubot, never
  // answered from what the default read as octocat.
  await s.hook.rebind(ref2, asHubot);
  assert.equal(s.hook.incarnationOf(ref2)?.ctx, s.identities.default);
  const after = await fetch(`${s.pr2}/user/monalisa`);
  assert.equal(after.status, 200, await after.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await after.json()) as { name?: string }).name, "read as hubot");
});

void test("a hovercard read that fails while its binding moves answers the moved binding", async (t) => {
  const s = await startWith(t, "purr-scoped-user-failed-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const read = s.gh.respondWhenGated(
    "user(login:$login)",
    { status: 500, body: "boom" },
    {
      as: hubot.login,
    },
  );
  const reading = fetch(`${s.pr}/user/octocat`);
  await read.reached();
  await s.hook.rebind(s.ref, { userId: "U_octocat" });
  read.release();
  const res = await reading;
  assert.equal(res.status, 409, await res.clone().text());
  assert.equal(await codeOf(res), "binding-gone");
});

void test("a PR's raw bytes are never stored, so a reuse after its binding ended is refused", async (t) => {
  const s = await startWith(t, "purr-scoped-raw-cache-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  const [raw = ""] = detached(s);
  const scopedRaw = `${s.pr}/repo/octo/smoke/raw?path=file.txt&rev=${s.head.oid}`;
  for (const url of [raw, scopedRaw]) {
    const res = await fetch(url);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("cache-control"), "private, no-store", url);
    assert.equal(res.headers.get("etag"), null, url);
    await res.arrayBuffer();
  }
  // The global route's bytes, read for no PR, keep their long-lived cache.
  const global = await fetch(
    `${new URL(s.pr).origin}/api/hosts/github.com/repos/octo/smoke/raw?path=file.txt&rev=${s.head.oid}`,
  );
  assert.equal(global.status, 200, await global.clone().text());
  assert.equal(global.headers.get("cache-control"), "private, immutable, max-age=31536000");
  await global.arrayBuffer();
  // The binding's context serves another user now: it has ended, and the same URLs, asked
  // again (never answered from a cache), are refused.
  await s.identities.default.account.signOut();
  assert.equal(s.hook.incarnationOf(s.ref), null);
  for (const url of [raw, scopedRaw]) {
    const res = await fetch(url);
    assert.equal(res.status, 409, url);
    assert.equal(await codeOf(res), "binding-gone");
  }
});

void test("a scoped repo read names the repository the PR's session opened at", async (t) => {
  const s = await startWith(t, "purr-scoped-repo-moved-", {});
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  // The repository was renamed: its session opened where GitHub located the PR.
  const session = s.sessions.peek(s.ref);
  assert.ok(session);
  session.repo = "octo/smoke-renamed";
  const read = (repo: string) =>
    fetch(`${s.pr}/repo/octo/${repo}/blob?path=file.txt&rev=${s.head.oid}`);
  const renamed = await read("smoke-renamed");
  assert.equal(renamed.status, 200, await renamed.clone().text());
  const stale = await read("smoke");
  assert.equal(stale.status, 400, await stale.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.equal(((await stale.json()) as { code?: string }).code, "repo-mismatch");
});

void test("signing out and in again as the same user ends the incarnation, and its minted URLs", async (t) => {
  const s = await startWith(t, "purr-scoped-sign-in-again-", {});
  const asked = fakeAttachmentHost(t);
  const before = incarnationOf(await fetch(`${s.pr}/session`));
  const url = await minted(s, before);
  // No read in between: the incarnation ends at the sign-out, not when a read notices.
  await s.gh.account.signOut();
  assert.equal(s.hook.incarnationOf(s.ref), null, "the sign-out ended the incarnation");
  await s.gh.account.switchUser("token_octocat", { id: "U_octocat", login: "octocat" });
  assert.equal(s.gh.account.storedUserId(), "U_octocat");
  assert.equal(s.hook.incarnationOf(s.ref), null, "the sign-in revived no incarnation");
  const refused = await fetch(url);
  assert.equal(refused.status, 409, await refused.clone().text());
  assert.equal(await codeOf(refused), "binding-gone");
  // Read again, the PR has a new incarnation, and the URL minted before still names nothing.
  const after = incarnationOf(await fetch(`${s.pr}/session`));
  assert.notEqual(after, before);
  const stale = await fetch(url);
  assert.equal(stale.status, 409, await stale.clone().text());
  assert.equal(await codeOf(stale), "binding-gone");
  assert.equal(asked.length, 0, "the attachment host is never asked");
});

/**
 * The default's next lease is taken across an account switch: by the time it is issued, the
 * default serves hubot. The request may reach GitHub as hubot; its reply must never reach the
 * tab that read as octocat.
 */
const switchDuringNextLease = (t: TestContext, s: Started): void => {
  const account = s.identities.default.account;
  const lease = account.lease.bind(account);
  let switched = false;
  t.mock.method(account, "lease", async () => {
    if (!switched) {
      switched = true;
      await account.activateIdentity(hubot.userId);
    }
    return lease();
  });
};

/** The answer's body: a `binding-gone` refusal, never the bytes the read fetched. */
const refusedWithNoBytes = async (res: Response): Promise<void> => {
  const body = await res.text();
  assert.equal(res.status, 409, body);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  const refusal = JSON.parse(body) as { code?: unknown; name?: unknown };
  assert.equal(refusal.code, "binding-gone");
  assert.ok(
    !("name" in refusal) && !body.includes("read as"),
    "the fetched answer reached the tab",
  );
};

void test("an asset read that races an account switch never delivers what it fetched", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-lease-switch-", { others: [hubot] });
  fakeAttachmentHost(t);
  const url = await minted(s, incarnationOf(await fetch(`${s.pr}/session`)));
  switchDuringNextLease(t, s);
  await refusedWithNoBytes(await fetch(url));
});

void test("an asset read whose account switches after its lease was issued never delivers", async (t) => {
  const s = await startWith(t, "purr-scoped-asset-issued-switch-", { others: [hubot] });
  const asked = fakeAttachmentHost(t);
  const url = await minted(s, incarnationOf(await fetch(`${s.pr}/session`)));
  const account = s.identities.default.account;
  const lease = account.lease.bind(account);
  t.mock.method(account, "lease", async () => {
    const issued = await lease();
    // The switch lands after the lease was issued, before its token is used.
    if (asked.length === 0) await account.activateIdentity(hubot.userId);
    return issued;
  });
  await refusedWithNoBytes(await fetch(url));
});

void test("a hovercard read that races an account switch never delivers the other account's answer", async (t) => {
  const s = await startWith(t, "purr-scoped-user-lease-switch-", { others: [hubot] });
  s.gh.respondAlways("user(login:$login)", (request) =>
    profileAnswer("monalisa", request.login ?? "nobody"),
  );
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  switchDuringNextLease(t, s);
  await refusedWithNoBytes(await fetch(`${s.pr}/user/monalisa`));
});

void test("a hovercard read whose pinned user is removed elsewhere is refused before any sweep", async (t) => {
  const s = await startWith(t, "purr-scoped-user-removed-", { others: [hubot] });
  await s.hook.rebind(s.ref, asHubot);
  const read = s.gh.respondWhenGated("user(login:$login)", profileAnswer("octocat", "hubot"), {
    as: hubot.login,
  });
  const reading = fetch(`${s.pr}/user/octocat`);
  await read.reached();
  // Another purr process removes hubot from the shared settings; nothing here has swept.
  const settings = s.gh.account.settings;
  settings.set(withoutIdentity(settings.get(), hubot.userId));
  read.release();
  await refusedWithNoBytes(await reading);
  assert.equal(s.hook.incarnationOf(s.ref), null);
});

void test("a hovercard read whose default user is replaced elsewhere is refused, never shown", async (t) => {
  const s = await startWith(t, "purr-scoped-user-default-replaced-", { others: [hubot] });
  assert.equal((await fetch(`${s.pr}/session`)).status, 200);
  assert.equal(s.hook.incarnationOf(s.ref)?.ctx, s.identities.default);
  const read = s.gh.respondWhenGated("user(login:$login)", profileAnswer("monalisa", "octocat"), {
    as: "octocat",
  });
  const reading = fetch(`${s.pr}/user/monalisa`);
  await read.reached();
  // Another purr process removes octocat and makes hubot active: no transition here yet.
  const settings = s.gh.account.settings;
  settings.set(setActive(withoutIdentity(settings.get(), "U_octocat"), hubot.userId));
  read.release();
  await refusedWithNoBytes(await reading);
  assert.equal(s.hook.incarnationOf(s.ref), null);
});

void test("raw image URLs built under one binding and first requested after rebind are refused with no bytes on both raw routes", async (t) => {
  const s = await startWith(t, "purr-scoped-raw-incarnation-", { others: [hubot] });
  const session = await fetch(`${s.pr}/session`);
  assert.equal(session.status, 200);
  const asOctocat = incarnationOf(session);
  const prRaw = `${s.pr}/raw?path=file.txt&rev=${s.head.oid}&incarnation=${encodeURIComponent(asOctocat)}`;
  const repoRaw = `${s.pr}/repo/octo/smoke/raw?path=file.txt&rev=${s.head.oid}&incarnation=${encodeURIComponent(asOctocat)}`;
  // Rebind to hubot before the raw URLs are ever requested.
  await s.hook.rebind(s.ref, asHubot);
  answerBuildAs(s.gh, 1, s.head.oid, hubot.login);
  const asHubotInc = s.hook.incarnationOf(s.ref)?.incarnation;
  assert.ok(asHubotInc && asHubotInc !== asOctocat);
  for (const url of [prRaw, repoRaw]) {
    const stale = await fetch(url);
    const body = await stale.text();
    assert.equal(stale.status, 409, `${url}: ${body}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
    assert.equal((JSON.parse(body) as { code?: unknown }).code, "binding-gone", url);
    assert.ok(!body.includes("line1"), `${url}: leaked raw bytes after rebind`);
  }
  // Current incarnation is served on both raw routes.
  for (const url of [
    `${s.pr}/raw?path=file.txt&rev=${s.head.oid}&incarnation=${encodeURIComponent(asHubotInc)}`,
    `${s.pr}/repo/octo/smoke/raw?path=file.txt&rev=${s.head.oid}&incarnation=${encodeURIComponent(asHubotInc)}`,
  ]) {
    const fresh = await fetch(url);
    assert.equal(fresh.status, 200, `${url}: ${await fresh.clone().text()}`);
    assert.equal(await fresh.text(), "line1\nline2\n");
  }
});
