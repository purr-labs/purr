// A purr server in its own process, for the multi-process outbox replay tests
// (`test/outboxReplayProcesses.test.ts`). Signed in as octocat, online; every
// `addComment` mutation it sends is recorded as a file under
// `<PURR_TEST_ROOT>/posts`, named by this process's pid, holding the body.
// While `<PURR_TEST_ROOT>/hold` exists, a post writes `posting-<pid>` there and
// waits for `hold` to go before GitHub answers it.
// Prints `PORT=<n>` once listening.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { startServer } from "../../src/server.ts";
import { createGitHubContext } from "../../src/github.ts";
import { fingerprint } from "../../src/account/fingerprints.ts";
import { createInMemorySettingsStore } from "../../src/account/settings.ts";
import type { Principal } from "../../src/account/account.ts";
import { ghIdentity } from "./accountFakes.ts";
import { rawPrResponse } from "./rawPrFixture.ts";

const root = process.env.PURR_TEST_ROOT ?? "";
const headOid = process.env.PURR_TEST_HEAD_OID ?? "";
const postsDir = join(root, "posts");
mkdirSync(postsDir, { recursive: true });

const token = "token_child";
const known = new Map<string, Principal>([
  [fingerprint(token), { host: "github.com", userId: "U_octocat", login: "octocat" }],
]);
const fingerprints = {
  get: (fp: string) => known.get(fp) ?? null,
  set: (fp: string, p: Principal) => {
    known.set(fp, p);
  },
};

const prJson = rawPrResponse({
  id: "PR_1",
  number: 1,
  title: "Smoke PR",
  body: "",
  url: "https://github.com/octo/smoke/pull/1",
  author: { login: "smoke" },
  baseRefName: "main",
  headRefName: "feature",
  headRefOid: headOid,
  isDraft: false,
  state: "OPEN",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  commits: [
    {
      oid: headOid,
      messageHeadline: "pr change",
      messageBody: "",
      authoredDate: "2026-09-01T00:00:00Z",
      committedDate: "2026-09-01T00:00:00Z",
      authors: [{ login: "smoke" }],
    },
  ],
  files: [{ path: "file.txt", additions: 1, deletions: 1 }],
  reviewDecision: "",
  statusCheckRollup: [],
  reviewRequests: [],
  latestReviews: [],
  updatedAt: "2026-09-01T00:00:00Z",
});

const json = (text: string): Response =>
  new Response(text, { status: 200, headers: { "content-type": "application/json" } });

let posts = 0;
const childFetch: typeof fetch = async (url, init) => {
  const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
  const body = typeof init?.body === "string" ? init.body : "";
  if (target.endsWith("/graphql")) {
    if (body.includes("addComment(input")) {
      if (existsSync(join(root, "hold"))) {
        writeFileSync(join(root, `posting-${process.pid}`), "");
        while (existsSync(join(root, "hold"))) {
          // oxlint-disable-next-line no-await-in-loop -- polling the test's file barrier
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      const sent: unknown = JSON.parse(body);
      const text =
        typeof sent === "object" && sent !== null && "variables" in sent
          ? JSON.stringify(sent.variables)
          : body;
      posts += 1;
      writeFileSync(join(postsDir, `${process.pid}-${posts}`), text);
      return json(
        JSON.stringify({ data: { addComment: { commentEdge: { node: { id: "C1" } } } } }),
      );
    }
    if (body.includes("... on PullRequest")) {
      return json(
        JSON.stringify({
          data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } },
        }),
      );
    }
    if (body.includes("PurrPullRequest")) return json(prJson);
  }
  return json("{}");
};

const ghCtx = createGitHubContext({
  host: "github.com",
  readGhToken: async () => token,
  settings: createInMemorySettingsStore({
    mode: { source: "gh" },
    activeUserId: "U_octocat",
    identities: [ghIdentity("octocat")],
  }),
  fingerprints,
  fetch: childFetch,
});
const server = await startServer({
  initial: null,
  port: 0,
  open: false,
  github: ghCtx.github,
  connectivity: ghCtx.connectivity,
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`PORT=${address.port}\n`);
