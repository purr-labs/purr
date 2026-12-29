// The scope census: every server read derived from a PR (a profile shown on it, its repository's
// files, an image in its text, its detached clone reads) has a route under the PR's path, served
// by the PR's existing binding. Every global route the server declares is classified here, so a
// new one cannot land without saying whether it reads for a PR; and each PR-derived read's
// scoped route, asked for a PR with no binding, is refused and binds nothing. An account switch
// while a scoped route reads ends its binding, and whatever it read is never delivered.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { BINDING_INCARNATION_HEADER, type AssetUrlsPayload } from "@purr/api-types";
import { hubot, startWith } from "./helpers/multiAccountServer.ts";
import { serverSources } from "./helpers/serverSources.ts";

/**
 * Every global route, as the server declares it: a `"<METHOD> /api/…"` route key, or a
 * `…_PATH` pattern over `/api/…`; and each route of one host, under `/api/hosts/<host>/`: a
 * `"<METHOD> <tail>"` key or a `…_TAIL` pattern of the table they are found in.
 */
const declaredGlobalRoutes = (): string[] => {
  const files = serverSources();
  const source = files.map((file) => file.source).join("\n");
  const keys = [...source.matchAll(/"((?:GET|POST|PUT|PATCH|DELETE) \/api\/[^"]*)"/g)].map(
    (match) => match[1] ?? "",
  );
  const patterns = [...source.matchAll(/^(?:export )?const (\w+_PATH) = \/\^\\\/api\\\//gm)].map(
    (match) => match[1] ?? "",
  );
  const ofOneHost = files.find(({ file }) => file === "hostRouteTable.ts")?.source ?? "";
  const tails = [
    ...ofOneHost.matchAll(/^ +"((?:GET|POST|PUT|PATCH|DELETE) [^"]*)",$/gm),
    ...ofOneHost.matchAll(/^(?:export )?const (\w+_TAIL) = /gm),
  ].map((match) => match[1] ?? "");
  return [...new Set([...keys, ...patterns, ...tails])].toSorted();
};

/**
 * A PR's images: read only through its scoped tails. The global asset proxy that read them is
 * retired, and answers every form 410 `retired`.
 */
const PR_IMAGES = ["GET asset/<token>", "POST asset-urls"] as const;

/** A global read derived from a PR, and the scoped tails (under `/api/pr/<change>/`) serving it. */
const PR_DERIVED: Record<string, readonly string[]> = {
  USER_TAIL: ["GET user/<login>"],
  REPOS_TAIL: ["GET repo/<owner>/<repo>/<tail>", "POST repo/<owner>/<repo>/<tail>"],
};

/** Every other global route, and why it reads nothing for one PR. */
const NOT_PR_DERIVED: Record<string, string> = {
  "DELETE auth/device": "account",
  "GET auth/gh-accounts": "account",
  "POST auth/confirm": "account",
  "POST auth/device": "account",
  "POST auth/gh": "account",
  "POST auth/identities/activate": "account",
  "POST auth/identities/load": "account",
  "POST auth/identities/profile": "account: an identity's own profile",
  "POST auth/identities/reach-refresh": "account",
  "POST auth/identities/remove": "account",
  "POST auth/keychain-retry": "account",
  "POST auth/sign-out": "account",
  "POST auth/token": "account",
  "GET /api/launch": "the app's start",
  "GET /api/hosts": "every server's accounts and network state",
  HOST_PATH: "one server's accounts, or a tail (`…_TAIL`, `auth/…`) of the server it names",
  "GET /api/events": "the event stream; each event names its change",
  "GET /api/mermaid-frame": "the diagram renderer's static document",
  "POST /api/lists/browse": "a list across PRs",
  "POST /api/lists/search": "a list across PRs",
  "GET /api/lists/recent": "a list across PRs",
  "GET /api/lists/activity": "a list: each entry answers by its own change",
  "POST /api/lists/identity": "a list: each entry answers by its own change",
  "POST /api/pr/open": "names a change; reads none of it",
  "POST /api/prs/resolve": "names a change; reads none of it",
  "POST /api/scopes/resolve": "names a list's scope; reads nothing of any PR",
  "PUT /api/presence": "the windows' tabs",
  "GET /api/storage": "storage on disk",
  "POST /api/storage/cleanup": "storage on disk",
  "PUT /api/storage/policy": "storage on disk",
  REPO_CLONE_TAIL: "storage on disk: a repository's clone",
  STORED_CLONE_TAIL: "storage on disk: one clone of its listing",
  "GET /api/ui-state": "app state",
  "PUT /api/ui-state/global": "app state",
  "PUT /api/ui-state/session": "app state",
  UI_STATE_PR_PATH: "app state: a PR's UI bucket, written with nothing of the PR read",
  RETIRED_PR_API_PATH: "refused: an outdated page's route shape",
  RETIRED_UI_STATE_PR_PATH: "refused: an outdated page's route shape",
  GLOBAL_ASSET_URLS_PATH: "images on a surface that reads for no change, judged with no account",
  "GET /api/ai/provider": "AI settings: who answers",
  "POST /api/ai/options": "AI settings: what there is to choose for a provider",
  "GET /api/ai/settings": "AI settings: who answers",
  "PUT /api/ai/settings": "AI settings: who answers",
  "PUT /api/ai/key": "AI settings: an API key",
  "DELETE /api/ai/key": "AI settings: an API key",
  "DELETE /api/ai/conversations": "AI conversations of every change, by change and account",
  "POST /api/ai/test": "AI settings: asks a provider a fixed question",
  "GET /api/usage": "usage reporting",
  "PUT /api/usage": "usage reporting",
  "POST /api/usage/notice": "usage reporting",
  "GET /api/whitespace-mode": "app state",
  "PUT /api/whitespace-mode": "app state",
};

void test("every global route is classified: a PR-derived read names its scoped route", () => {
  assert.deepEqual(
    declaredGlobalRoutes(),
    [...Object.keys(PR_DERIVED), ...Object.keys(NOT_PR_DERIVED)].toSorted(),
    "a global route was added or removed: classify it here, with a scoped route if it reads for a PR",
  );
});

void test("each PR-derived read's scoped route refuses a PR with no binding, and binds nothing", async (t) => {
  const s = await startWith(t, "purr-scope-census-", {});
  const rev = s.head.oid;
  /** One request per scoped route in `PR_DERIVED`, then the PR's detached clone reads. */
  const requests: Record<string, [string, RequestInit?]> = {
    "GET asset/<token>": [`${s.pr}/asset/e30.e30`],
    "POST asset-urls": [
      `${s.pr}/asset-urls`,
      {
        method: "POST",
        body: JSON.stringify({ incarnation: "unbound", urls: ["https://x/a.png"] }),
      },
    ],
    "GET user/<login>": [`${s.pr}/user/octocat`],
    "GET repo/<owner>/<repo>/<tail>": [`${s.pr}/repo/octo/smoke/blob?path=file.txt&rev=${rev}`],
    "POST repo/<owner>/<repo>/<tail>": [
      `${s.pr}/repo/octo/smoke/highlight/bulk`,
      { method: "POST", body: JSON.stringify({ files: [] }) },
    ],
    "GET raw": [`${s.pr}/raw?path=file.txt&rev=${rev}`],
    "GET line-history": [`${s.pr}/line-history?path=file.txt&rev=${rev}&line=2&side=RIGHT`],
  };
  assert.deepEqual(
    Object.keys(requests).toSorted(),
    [...Object.values(PR_DERIVED).flat(), ...PR_IMAGES, "GET raw", "GET line-history"].toSorted(),
  );
  const before = s.gh.requests().length;
  for (const [route, [url, init]] of Object.entries(requests)) {
    const res = await fetch(url, {
      ...init,
      headers: { "content-type": "application/json", "x-purr-account": s.gh.account.revision() },
    });
    assert.equal(res.status, 409, `${route}: ${await res.clone().text()}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
    const body = (await res.json()) as { code?: unknown };
    assert.equal(body.code, "binding-gone", route);
  }
  assert.equal(s.hook.identityOf(s.ref), undefined);
  assert.deepEqual(s.hook.retained(), { bound: [], served: [] });
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");
});

const ATTACHMENT = "https://github.com/user-attachments/assets/0d1f3c2a-image";

/** GitHub's attachment host, faked: answers `ATTACHMENT` with a PNG. */
const fakeAttachmentHost = (t: TestContext): void => {
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url !== ATTACHMENT) return original(input, init);
    return new Response(Buffer.from("89504e47", "hex"), {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  });
};

void test("an account switch while any scoped route reads never delivers what it read", async (t) => {
  /** Each scoped route, asked for the PR at `pr` at `rev`; `asset` is a URL minted for it. */
  const routes: Record<string, (pr: string, rev: string, asset: string) => [string, RequestInit?]> =
    {
      "GET asset/<token>": (_pr, _rev, asset) => [asset],
      "POST asset-urls": (pr) => [`${pr}/asset-urls`, { method: "POST" }],
      "GET user/<login>": (pr) => [`${pr}/user/monalisa`],
      "GET repo/<owner>/<repo>/<tail>": (pr, rev) => [
        `${pr}/repo/octo/smoke/blob?path=file.txt&rev=${rev}`,
      ],
      "POST repo/<owner>/<repo>/<tail>": (pr) => [
        `${pr}/repo/octo/smoke/highlight/bulk`,
        { method: "POST", body: JSON.stringify({ files: [] }) },
      ],
      "GET raw": (pr, rev) => [`${pr}/raw?path=file.txt&rev=${rev}`],
      "GET line-history": (pr, rev) => [
        `${pr}/line-history?path=file.txt&rev=${rev}&line=2&side=RIGHT`,
      ],
    };
  assert.deepEqual(
    Object.keys(routes).toSorted(),
    [...Object.values(PR_DERIVED).flat(), ...PR_IMAGES, "GET raw", "GET line-history"].toSorted(),
  );
  fakeAttachmentHost(t);
  for (const [route, request] of Object.entries(routes)) {
    const s = await startWith(t, "purr-scope-census-lease-", { others: [hubot] });
    s.gh.respondAlways("user(login:$login)", JSON.stringify({ data: { user: null } }));
    // Bound by its tab's acting read, with no session open: a read opens it.
    const acting = await fetch(`${s.pr}/acting`);
    assert.equal(acting.status, 200);
    const incarnation = acting.headers.get(BINDING_INCARNATION_HEADER) ?? "";
    const minting = await fetch(`${s.pr}/asset-urls`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ incarnation, urls: [ATTACHMENT] }),
    });
    assert.equal(minting.status, 200, await minting.clone().text());
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
    const [minted] = ((await minting.json()) as AssetUrlsPayload).urls;
    assert.equal(minted?.kind, "minted");
    const asset = `${new URL(s.pr).origin}${minted.url}`;
    // The default's next lease is issued after it switched to hubot.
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
    const [url, init] = request(s.pr, s.head.oid, asset);
    const body = init?.body ?? JSON.stringify({ incarnation, urls: [] });
    const res = await fetch(url, {
      ...init,
      ...(init?.method === "POST" ? { body } : {}),
      headers: { "content-type": "application/json" },
    });
    const text = await res.text();
    if (!switched) {
      // It reads nothing as an account: nothing switched under it.
      assert.equal(res.status, 200, `${route}: ${text}`);
      assert.equal(route, "POST asset-urls", `${route} read nothing as an account`);
    } else {
      // Whatever it asked, as whichever account, only the refusal reaches the tab.
      assert.equal(res.status, 409, `${route}: ${text}`);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
      assert.equal((JSON.parse(text) as { code?: unknown }).code, "binding-gone", route);
    }
  }
});

void test("images on a surface that reads for no change are judged with no account and never minted", async (t) => {
  const s = await startWith(t, "purr-scope-census-global-images-", {});
  const origin = new URL(s.pr).origin;
  const before = s.gh.requests().length;
  const res = await fetch(`${origin}/api/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      urls: [
        "https://images.example.test/purr.png",
        ATTACHMENT,
        "https://raw.githubusercontent.com/octo/smoke/main/logo.png",
        `${origin}/api/asset-proxy?url=${encodeURIComponent(ATTACHMENT)}`,
        "javascript:alert(1)",
      ],
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("x-purr-account"), null, "no account is stamped");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON responses
  assert.deepEqual(((await res.json()) as AssetUrlsPayload).urls, [
    { kind: "held", host: "images.example.test" },
    // An attachment is read with an account's token: with no change, none is chosen.
    { kind: "blocked" },
    // GitHub's public user content is read with no token: loaded as written, as before.
    { kind: "direct" },
    { kind: "blocked" },
    { kind: "blocked" },
  ]);
  assert.equal(s.gh.requests().length, before, "GitHub is asked nothing");

  // Refused for its origin before anything is read, it names no account either.
  const foreign = await fetch(`${origin}/api/asset-urls`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ urls: [] }),
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("x-purr-account"), null, "a refusal stamps no account");
});
