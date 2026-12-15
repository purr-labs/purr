// An attachment is a PR write (PR 4a, spec §8.3): `POST …/attachments` of a PR is admitted as
// the PR's identity, at its revision, and uploads through that identity's client.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AttachmentPayload } from "@purr/api-types";
import { hubot, startTwoIdentities } from "./helpers/multiAccountServer.ts";

const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001",
  "hex",
);

// The tab names its identity by key on the wire.
const keyOf = (userId: string): string => `github:github.com:${encodeURIComponent(userId)}`;

const upload = (pr: string, userId: string, revision: string): Promise<Response> =>
  fetch(`${pr}/attachments`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-purr-account": revision,
      "x-purr-identity": keyOf(userId),
    },
    body: JSON.stringify({
      name: "shot.png",
      contentType: "image/png",
      data: PNG.toString("base64"),
    }),
  });

void test("an attachment uploads as the PR's identity", async (t) => {
  const s = await startTwoIdentities(t, "purr-attachments-as-tab-");
  s.gh.respondWhen("GET /repos/octo/smoke", { status: 200, body: { id: 4242 } }, { as: "hubot" });
  s.gh.respondWhen(
    "POST /user-attachments/assets",
    { status: 200, body: { url: "https://github.com/user-attachments/assets/u-1" } },
    { as: "hubot" },
  );

  const res = await upload(s.pr2, hubot.userId, s.hubotCtx.account.revision());
  const text = await res.text();
  assert.equal(res.status, 200, text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON response
  assert.deepEqual(JSON.parse(text) as AttachmentPayload, {
    url: "https://github.com/user-attachments/assets/u-1",
  });
  await s.gh.idle();
  const sent = s.gh
    .requests()
    .filter((r) => r.path === "/repos/octo/smoke" || r.path === "/user-attachments/assets")
    .map((r) => [r.method, r.path, r.login]);
  assert.deepEqual(sent, [
    ["GET", "/repos/octo/smoke", "hubot"],
    ["POST", "/user-attachments/assets", "hubot"],
  ]);
  assert.equal(res.headers.get("x-purr-account"), s.hubotCtx.account.revision());
});

void test("an attachment naming another identity is refused", async (t) => {
  const s = await startTwoIdentities(t, "purr-attachments-as-other-");
  const before = s.gh.requests().length;

  // PR 2 is hubot's: a tab naming octocat (at octocat's revision) is not served there.
  const res = await upload(s.pr2, "U_octocat", s.gh.account.revision());
  assert.equal(res.status, 409, await res.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON response
  assert.equal(((await res.json()) as { code?: unknown }).code, "identity-changed");

  // Named rightly but at another revision: refused, never re-routed.
  const stale = await upload(s.pr2, hubot.userId, s.gh.account.revision());
  assert.equal(stale.status, 409, await stale.clone().text());
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test-side trust boundary for the server's own JSON response
  assert.equal(((await stale.json()) as { code?: unknown }).code, "account-changed");

  await s.gh.idle();
  assert.equal(s.gh.requests().length, before, "nothing reached GitHub");
});
