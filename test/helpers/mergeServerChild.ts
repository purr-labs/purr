// A purr server in its own process, for the multi-process merge tests
// (async-merge spec §3.6). Started by `test/mergeMultiProcess.test.ts` with:
//
//   argv: <mode> <barrierDir> <clockOffsetMs>
//
// `--pause-submitted` lets the claim publish and then holds `submitted.json`
// forever, so the test can kill the process between the two. Any other mode
// publishes normally. Prints `PORT=<n>` once listening.

import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { startServer } from "../../src/server.ts";
import { createGitHubContext } from "../../src/github.ts";
import { fingerprint } from "../../src/account/fingerprints.ts";
import { createInMemorySettingsStore } from "../../src/account/settings.ts";
import { ghIdentity } from "./accountFakes.ts";
import { rawPrResponse } from "./rawPrFixture.ts";

const [mode = "", barrier = "", offsetArg = "0"] = process.argv.slice(2);
const offset = Number(offsetArg);
const root = dirname(barrier);
const putsDir = join(root, "puts");
mkdirSync(putsDir, { recursive: true });
const headOid = process.env.PURR_TEST_HEAD_OID ?? "";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `ready()` holds, failing after 20s so a broken fixture ends the test. */
const until = async (ready: () => boolean): Promise<void> => {
  const deadline = Date.now() + 20_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`barrier timed out in ${barrier}`);
    // oxlint-disable-next-line no-await-in-loop -- polling a file barrier
    await sleep(10);
  }
};

const beforePublish = async (_tmp: string, finalPath: string): Promise<void> => {
  const name = basename(finalPath);
  if (mode === "--pause-submitted" && name === "submitted.json") {
    writeFileSync(join(barrier, `paused-${process.pid}`), "");
    await until(() => existsSync(join(barrier, "never")));
  }
};

const token = "token_child";
const fingerprintsStore = new Map([
  [fingerprint(token), { host: "github.com", userId: "U_octocat", login: "octocat" }],
]);
const fingerprints = {
  get: (fp: string) => fingerprintsStore.get(fp) ?? null,
  set: (fp: string, p: import("../../src/account/account.ts").Principal) => {
    fingerprintsStore.set(fp, p);
  },
};

const prJson = (oid: string): string =>
  rawPrResponse({
    id: "PR_1",
    number: 1,
    title: "Smoke PR",
    body: "",
    url: "https://github.com/octo/smoke/pull/1",
    author: { login: "smoke" },
    baseRefName: "main",
    headRefName: "feature",
    headRefOid: oid,
    isDraft: false,
    state: "OPEN",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    commits: [
      {
        oid,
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

const boxJson = (oid: string): string =>
  JSON.stringify({
    data: {
      repository: {
        id: "R_1",
        viewerPermission: "WRITE",
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        viewerDefaultMergeMethod: "SQUASH",
        deleteBranchOnMerge: false,
        autoMergeAllowed: true,
        defaultBranchRef: { name: "main" },
        mergeQueue: null,
        pullRequest: {
          id: "PR_1",
          number: 1,
          state: "OPEN",
          isDraft: false,
          headRefOid: oid,
          baseRefName: "main",
          mergeStateStatus: "CLEAN",
          mergeable: "MERGEABLE",
          headRef: { id: "REF_feature", name: "feature" },
          headRepository: { id: "R_1" },
          baseRepository: { id: "R_1" },
          autoMergeRequest: null,
          mergeQueueEntry: null,
          viewerCanUpdateBranch: false,
          viewerCanMergeAsAdmin: false,
          reviewDecision: null,
          baseRef: null,
          mergeHeadline: "Merge pull request #1 from octo/feature",
          mergeBody: "",
          squashHeadline: "pr change (#1)",
          squashBody: "",
          stackEntry: null,
          stack: null,
        },
      },
    },
  });

const childFetch: typeof fetch = async (url, init) => {
  const target = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
  const method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? init.body : "";

  if (target.endsWith("/graphql")) {
    if (body.includes("viewerMergeHeadlineText")) {
      return new Response(boxJson(headOid), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (body.includes("... on PullRequest")) {
      return new Response(
        JSON.stringify({
          data: { node: { number: 1, repository: { nameWithOwner: "octo/smoke" } } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (body.includes("PurrPullRequest")) {
      return new Response(prJson(headOid), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  if (method === "PUT" && target.includes("merge-async")) {
    writeFileSync(join(putsDir, `${process.pid}-${Date.now()}`), "");
    let first = false;
    try {
      closeSync(openSync(join(root, "first-put"), "wx"));
      first = true;
    } catch {}
    if (first) {
      return new Response(JSON.stringify({ status: "pending", details: { uuid: "u1" } }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        status: "pending",
        details: {
          uuid: "u1",
          merge_method: "squash",
          merge_action: "direct_merge",
          bypass_rules: false,
        },
      }),
      { status: 409, headers: { "content-type": "application/json" } },
    );
  }

  if (method === "GET" && target.includes("merge-async/u1")) {
    const readyFile = join(root, "ready-merged");
    const pendingMarker = join(root, "polled-pending");
    if (!existsSync(readyFile)) {
      try {
        writeFileSync(pendingMarker, "");
      } catch {}
      return new Response(JSON.stringify({ status: "pending", details: { uuid: "u1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "merged", details: { sha: "f".repeat(40) } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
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
  now: () => Date.now() + offset,
  sleep: async () => {},
  mergeOpStoreOptions: { beforePublish },
  github: ghCtx.github,
  connectivity: ghCtx.connectivity,
});
const address = server.address();
if (address === null || typeof address === "string") throw new Error("no port");
process.stdout.write(`PORT=${address.port}\n`);
