// The install fixtures the upgrade journey starts from, and how each was recorded:
// which pinned commit ran, and what it was asked to do over HTTP. Run by
// `scripts/recordInstallFixture.ts`; the recorded trees are committed under
// `test/fixtures/installs/<name>/`.

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  ghWorld,
  type InstallRepo,
  type InstallServer,
  startInstallServer,
} from "./installServer.ts";
import {
  commentsPost,
  GHE_HOST,
  HUBOT,
  mergePr3,
  nodeLookups,
  OCTOCAT,
  prHead,
  reviewerReads,
  routingReads,
  unreachableFor,
} from "./installGitHub.ts";
import type { ChildCommand } from "./installServerChild.ts";
import type { Viewer } from "../../src/account/account.ts";

export interface RecordingContext {
  root: string;
  repo: InstallRepo;
  /** The pinned commit's `installServerChild.ts`. */
  entry: string;
  state: string;
  cache: string;
}

export type Recording = (ctx: RecordingContext) => Promise<void>;

export interface InstallFixture {
  name: string;
  /** The pinned commit, as purr-labs/purr names it. */
  commit: string;
  /** What the recorded install holds, in one paragraph. */
  contents: string;
  record: Recording;
}

export const PR1 = { owner: "octo", repo: "smoke", number: 1 } as const;
export const PR2 = { owner: "octo", repo: "smoke", number: 2 } as const;
export const PR3 = { owner: "octo", repo: "smoke", number: 3 } as const;
export const PR1_KEY = "octo/smoke#1";
export const PR2_KEY = "octo/smoke#2";
export const PR3_KEY = "octo/smoke#3";
/** The F1 CLI instance's tab, on the Enterprise host. */
export const GHE_PR = { owner: "faux-org", repo: "widgets", number: 7 } as const;
export const GHE_PR_KEY = "faux-org/widgets#7";
/** octocat on the Enterprise host: another account than github.com's octocat. */
export const GHE_OCTOCAT = { id: "U_ghe_octocat", login: "octocat" } as const;
/** F0's second CLI instance: a purr started in another directory, with its own strip. */
export const SECOND_DIR = "second";
/** The strip F0's second instance saved, as the pinned client sends it. */
export const SECOND_STRIP = {
  tabs: [PR2, PR1],
  activeTab: PR2_KEY,
  tabIdentities: {
    [PR2_KEY]: { title: "Say more in the README", asOf: "2026-09-01T00:10:00.000Z" },
    [PR1_KEY]: { title: "Widen the widget", asOf: "2026-09-01T00:10:00.000Z" },
  },
  tabGroups: [],
};
/** F1's reply draft on PR 2, hubot's, and the thread it answers. */
export const REPLY_DRAFT_KEY = "reply|PRRT_readme";
export const REPLY_DRAFT = "Agreed, I will say why.";
/** The body of the comment F0 queued while GitHub was unreachable. */
export const QUEUED_BODY = "Queued while offline: why 150?";
/** F1's unsaved review body on PR 2, hubot's. */
export const UNSAVED_REVIEW_BODY = "Looks fine, but say why in the README too.";

/** JSON over HTTP against `server`, failing loudly on a non-2xx answer. */
export const call = async <T = unknown>(
  server: InstallServer,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<T> => {
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `${method} ${path} → ${res.status}: ${text}\n--- server stderr ---\n${server.stderr()}`,
    );
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the caller names the route's payload
  return (text === "" ? null : JSON.parse(text)) as T;
};

export interface AuthPayload {
  revision: string;
  state: string;
  login: string | null;
  identities?: { userId: string; login: string; source: string }[];
}

/** Waits for the account to settle into `state` (it verifies its token at boot). */
export const authWhen = async (
  server: InstallServer,
  ok: (auth: AuthPayload) => boolean,
): Promise<AuthPayload> => {
  let last: AuthPayload | null = null;
  for (let i = 0; i < 200; i++) {
    // oxlint-disable-next-line no-await-in-loop -- polling the server's boot verification
    last = await call<AuthPayload>(server, "GET", "/api/auth");
    if (ok(last)) return last;
    // oxlint-disable-next-line no-await-in-loop -- polling the server's boot verification
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `auth never settled: ${JSON.stringify(last)}\n--- server stderr ---\n${server.stderr()}`,
  );
};

export const prPath = (pr: { owner: string; repo: string; number: number }): string =>
  `/api/pr/${pr.owner}/${pr.repo}/${pr.number}`;

interface SessionPayload {
  snapshotId: string;
  headFiles: { path: string; blob: string }[];
}

/** F0's review work on PR 1, as a reviewer would leave it: a mark, a note, a queued comment. */
const reviewPr1 = async (server: InstallServer, repo: InstallRepo, revision: string) => {
  const write = { "X-Purr-Account": revision };
  const session = await call<SessionPayload>(server, "GET", `${prPath(PR1)}/session`);
  await call(server, "GET", `${prPath(PR1)}/review`);
  await call(
    server,
    "POST",
    `${prPath(PR1)}/marks`,
    {
      scope: "head",
      expectedBase: repo.base,
      expectedHead: prHead(repo, 1),
      path: "src/widget.ts",
      side: "RIGHT",
      start: 5,
      end: 6,
      on: true,
      mode: "shown",
    },
    write,
  );
  const blob = session.headFiles.find((f) => f.path === "src/widget.ts")?.blob;
  if (blob === undefined) throw new Error("PR 1's session has no src/widget.ts");
  await call(
    server,
    "POST",
    `${prPath(PR1)}/notes`,
    { blobSha: blob, line: 6, side: "RIGHT", name: "extra-flag", note: "Who reads extra?" },
    write,
  );
  await server.command(unreachableFor(QUEUED_BODY));
  await call(
    server,
    "POST",
    `${prPath(PR1)}/review/comments`,
    { path: "src/widget.ts", line: 16, body: QUEUED_BODY },
    write,
  );
};

const recordF0: Recording = async ({ repo, entry, state, cache, root }) => {
  // A second purr, started in another directory, saves its own strip the way this
  // build's client does: in its instance's session bucket, with no tab identities.
  // First: a build with per-instance strips adopts a global strip into whichever
  // instance loads the file next.
  const secondDir = join(root, SECOND_DIR);
  mkdirSync(secondDir, { recursive: true });
  const second = await startInstallServer({
    entry,
    cwd: secondDir,
    state,
    cache,
    home: root,
    config: ghWorld("github.com", [OCTOCAT], "octocat"),
  });
  try {
    await authWhen(second, (a) => a.state === "signed-in");
    await call(second, "PUT", "/api/ui-state/session", SECOND_STRIP);
  } finally {
    await second.stop();
  }
  // purr run in the user's checkout, with gh signed in and no settings file: a legacy
  // "auto" install.
  const server = await startInstallServer({
    entry,
    cwd: repo.clone,
    state,
    cache,
    home: root,
    config: ghWorld("github.com", [OCTOCAT], "octocat"),
  });
  try {
    await register(server, [
      ...reviewerReads(repo, OCTOCAT, { as: false, byPr: false, seeded: true }),
      ...nodeLookups({ byId: false }),
    ]);
    const auth = await authWhen(server, (a) => a.state === "signed-in");
    await reviewPr1(server, repo, auth.revision);
    await call(server, "PUT", `/api/ui-state/pr/octo/smoke/1`, {
      scope: "head",
      path: "src/widget.ts",
      dir: null,
      drafts: { "file|src/widget.ts": "Half-written thought about the widget" },
    });
    // The two-tab strip in the shape a client from before per-instance strips wrote it:
    // in the shared global bucket, which this build still reads and adopts.
    await call(server, "PUT", "/api/ui-state/global", {
      theme: "dark",
      tabs: [PR1, PR2],
      activeTab: PR1_KEY,
    });
    if (!existsSync(join(state, "octo__smoke__1.outbox.json"))) {
      throw new Error("the offline comment did not queue");
    }
  } finally {
    await server.stop();
  }
};

/** Registers `commands` in order. */
export const register = async (server: InstallServer, commands: ChildCommand[]): Promise<void> => {
  for (const command of commands) {
    // oxlint-disable-next-line no-await-in-loop -- rules register in order
    await server.command(command);
  }
};

export interface Acting {
  userId: string;
  login: string;
  revision: string;
}

/** A PR write's headers, as a tab sends them: its identity and that identity's revision. */
export const prHeaders = (acting: Acting): Record<string, string> => ({
  "X-Purr-Account": acting.revision,
  "X-Purr-Identity": acting.userId,
});

export const actingOf = (
  server: InstallServer,
  pr: { owner: string; repo: string; number: number },
) => call<Acting>(server, "GET", `${prPath(pr)}/acting`);

/**
 * The GitHub of a build with identities: every identity reads every PR, comments post.
 * `seeded`: PR 1's viewer-only state is there too (see `reviewerReads`).
 */
export const multiIdentityGitHub = (
  repo: InstallRepo,
  viewers: readonly Viewer[],
  opts: { seeded: boolean },
): ChildCommand[] => [
  ...viewers.flatMap((v) => reviewerReads(repo, v, { as: true, byPr: true, seeded: opts.seeded })),
  ...nodeLookups({ byId: true }),
  ...routingReads(),
  ...commentsPost(),
];

const recordF1: Recording = async ({ root, repo, entry, state, cache }) => {
  // The desktop app on github.com, run fresh: octocat signs in through gh, hubot with a
  // token kept in the file keychain.
  const desktop = await startInstallServer({
    entry,
    cwd: repo.clone,
    state,
    cache,
    home: root,
    config: {
      ...ghWorld("github.com", [OCTOCAT], "octocat", [{ token: "token_hubot", viewer: HUBOT }]),
      shell: "desktop",
    },
  });
  // A CLI purr on an Enterprise host, at the same time, sharing the state directory:
  // started in its checkout of faux-org/widgets.
  const cli = await startInstallServer({
    entry,
    cwd: repo.gheClone,
    state,
    cache,
    home: root,
    config: ghWorld(GHE_HOST, [GHE_OCTOCAT], "octocat"),
  });
  try {
    await register(desktop, [
      ...multiIdentityGitHub(repo, [OCTOCAT, HUBOT], { seeded: true }),
      ...mergePr3(),
    ]);
    await register(cli, multiIdentityGitHub(repo, [GHE_OCTOCAT], { seeded: false }));
    let auth = await authWhen(desktop, (a) => a.state === "signed-out");
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/gh",
      { ghAccount: "octocat" },
      { "X-Purr-Account": auth.revision },
    );
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/token",
      { token: "token_hubot" },
      { "X-Purr-Account": auth.revision },
    );
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/identities/activate",
      { userId: OCTOCAT.id },
      { "X-Purr-Account": auth.revision },
    );
    if (auth.login !== "octocat" || auth.identities?.length !== 2) {
      throw new Error(`unexpected identities: ${JSON.stringify(auth)}`);
    }

    // PR 1 and PR 2 open as octocat; PR 2's tab switches to hubot.
    await reviewPr1Light(desktop, repo);
    await call(desktop, "GET", `${prPath(PR2)}/session`);
    const acting2 = await actingOf(desktop, PR2);
    const switched = await call<Acting>(
      desktop,
      "PUT",
      `${prPath(PR2)}/acting`,
      { userId: HUBOT.id },
      prHeaders(acting2),
    );
    if (switched.userId !== HUBOT.id) throw new Error("PR 2 did not switch to hubot");
    await call(desktop, "GET", `${prPath(PR2)}/review`);

    // PR 3 merges.
    await call(desktop, "GET", `${prPath(PR3)}/session`);
    const acting3 = await actingOf(desktop, PR3);
    const merge = await call<{ box: { startActions: { action: string; pin: string }[] } | null }>(
      desktop,
      "GET",
      `${prPath(PR3)}/merge`,
    );
    const pin = merge.box?.startActions.find((a) => a.action === "merge")?.pin;
    if (pin === undefined) throw new Error(`PR 3 offers no merge: ${JSON.stringify(merge)}`);
    await call(
      desktop,
      "POST",
      `${prPath(PR3)}/merge`,
      {
        action: "merge",
        pin,
        clientToken: "record-f1",
        method: "SQUASH",
        expectedHeadOid: prHead(repo, 3),
        commitHeadline: "Add notes (#3)",
        commitBody: "",
        deleteBranch: false,
      },
      prHeaders(acting3),
    );

    // What the desktop app's client saved: the strip with snapshots, identities and a
    // group, an unsaved review body, and the browse list's identity filter.
    const snapshots = await call<{ identities: Record<string, unknown> }>(
      desktop,
      "GET",
      `/api/prs/identity?prs=${encodeURIComponent([PR1_KEY, PR2_KEY, PR3_KEY].join(","))}`,
    );
    await call(desktop, "PUT", "/api/ui-state/session", {
      tabs: [PR1, PR2, PR3],
      activeTab: PR2_KEY,
      tabIdentities: snapshots.identities,
      tabActing: { [PR1_KEY]: OCTOCAT.id, [PR2_KEY]: HUBOT.id, [PR3_KEY]: OCTOCAT.id },
      tabGroups: [
        {
          id: "group-widget-work",
          name: "Widget work",
          color: "blue",
          keys: [PR1_KEY, PR2_KEY],
          excluded: [PR3_KEY],
        },
      ],
    });
    await call(desktop, "PUT", "/api/ui-state/pr/octo/smoke/2", {
      scope: "head",
      path: "README.md",
      dir: null,
      drafts: { [`review-body|${HUBOT.id}`]: UNSAVED_REVIEW_BODY, [REPLY_DRAFT_KEY]: REPLY_DRAFT },
      draftMeta: { [REPLY_DRAFT_KEY]: { owner: HUBOT.id } },
    });
    await call(desktop, "PUT", "/api/ui-state/global", {
      theme: "light",
      browseIdentities: [HUBOT.id],
    });

    // The CLI instance signs in on its host, opens its PR there, and saves its own
    // strip in the same file.
    let cliAuth = await authWhen(cli, (a) => a.state === "signed-out");
    cliAuth = await call<AuthPayload>(
      cli,
      "POST",
      "/api/auth/gh",
      { ghAccount: "octocat" },
      { "X-Purr-Account": cliAuth.revision },
    );
    if (cliAuth.state !== "signed-in") throw new Error("the CLI instance did not sign in");
    const gheSession = await call<{ pr: { title: string } }>(
      cli,
      "GET",
      `${prPath(GHE_PR)}/session`,
    );
    const gheActing = await actingOf(cli, GHE_PR);
    await call(cli, "GET", `${prPath(GHE_PR)}/review`);
    await call(cli, "PUT", "/api/ui-state/session", {
      tabs: [GHE_PR],
      activeTab: GHE_PR_KEY,
      // The client snapshots an open tab's title from its session.
      tabIdentities: {
        [GHE_PR_KEY]: { title: gheSession.pr.title, asOf: new Date().toISOString() },
      },
      tabActing: { [GHE_PR_KEY]: gheActing.userId },
    });
    // The desktop app writes again after it: neither instance's strip may be lost.
    await call(desktop, "PUT", "/api/ui-state/session", { activeTab: PR1_KEY });
  } finally {
    await cli.stop();
    await desktop.stop();
  }
};

/** Opens PR 1 with a mark on it (F1's review work). */
const reviewPr1Light = async (server: InstallServer, repo: InstallRepo): Promise<void> => {
  await call(server, "GET", `${prPath(PR1)}/session`);
  const acting = await actingOf(server, PR1);
  await call(server, "GET", `${prPath(PR1)}/review`);
  await call(
    server,
    "POST",
    `${prPath(PR1)}/marks`,
    {
      scope: "head",
      expectedBase: repo.base,
      expectedHead: prHead(repo, 1),
      path: "src/widget.ts",
      side: "RIGHT",
      start: 5,
      end: 6,
      on: true,
      mode: "shown",
    },
    prHeaders(acting),
  );
};

/** A draft key with no identity after it: a review body saved while no identity was known. */
export const OWNERLESS_REVIEW_BODY = "Saved before anyone signed in.";

/** An acting answer from F2's build on: the identity's key beside its id. */
interface KeyedActing extends Acting {
  identityKey: string;
}

/**
 * A PR write's headers as a client on the additive wire sends them: the identity named by its
 * key.
 */
const keyedHeaders = (acting: KeyedActing): Record<string, string> => ({
  "X-Purr-Account": acting.revision,
  "X-Purr-Identity": acting.identityKey,
});

/**
 * F2: the first build where all answers carry locators and identity keys beside the old names and
 * PR routes also answer by locator. A client that held the server's refs: it reaches each PR by
 * the locator an answer gave it and names its identity by key. The web client of that build still
 * saved ui-state in the shapes before (owner and repo, identity ids).
 */
const recordF2: Recording = async ({ root, repo, entry, state, cache }) => {
  const desktop = await startInstallServer({
    entry,
    cwd: repo.clone,
    state,
    cache,
    home: root,
    config: {
      ...ghWorld("github.com", [OCTOCAT], "octocat", [{ token: "token_hubot", viewer: HUBOT }]),
      shell: "desktop",
    },
  });
  try {
    await register(desktop, multiIdentityGitHub(repo, [OCTOCAT, HUBOT], { seeded: true }));
    let auth = await authWhen(desktop, (a) => a.state === "signed-out");
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/gh",
      { ghAccount: "octocat" },
      { "X-Purr-Account": auth.revision },
    );
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/token",
      { token: "token_hubot" },
      { "X-Purr-Account": auth.revision },
    );
    auth = await call<AuthPayload>(
      desktop,
      "POST",
      "/api/auth/identities/activate",
      { userId: OCTOCAT.id },
      { "X-Purr-Account": auth.revision },
    );
    if (auth.login !== "octocat" || auth.identities?.length !== 2) {
      throw new Error(`unexpected identities: ${JSON.stringify(auth)}`);
    }

    // Each PR's locator, from the server's reading of its text; then its session by locator.
    const routeOf = async (pr: { owner: string; repo: string; number: number }) => {
      const text = `${pr.owner}/${pr.repo}#${pr.number}`;
      const resolved = await call<{ ref: { locator: string } | null }>(
        desktop,
        "POST",
        "/api/prs/resolve",
        { text },
      );
      if (resolved.ref === null) throw new Error(`no locator for ${text}`);
      const route = `/api/pr/${encodeURIComponent(resolved.ref.locator)}`;
      await call(desktop, "GET", `${route}/session`);
      return route;
    };
    const route1 = await routeOf(PR1);
    const route2 = await routeOf(PR2);

    // PR 1, by its locator, as octocat named by key: a mark.
    const acting1 = await call<KeyedActing>(desktop, "GET", `${route1}/acting`);
    await call(desktop, "GET", `${route1}/review`, undefined, keyedHeaders(acting1));
    await call(
      desktop,
      "POST",
      `${route1}/marks`,
      {
        scope: "head",
        expectedBase: repo.base,
        expectedHead: prHead(repo, 1),
        path: "src/widget.ts",
        side: "RIGHT",
        start: 5,
        end: 6,
        on: true,
        mode: "shown",
      },
      keyedHeaders(acting1),
    );

    // PR 2, by its locator, switches to hubot.
    const acting2 = await call<KeyedActing>(desktop, "GET", `${route2}/acting`);
    const switched = await call<KeyedActing>(
      desktop,
      "PUT",
      `${route2}/acting`,
      { userId: HUBOT.id },
      keyedHeaders(acting2),
    );
    if (switched.userId !== HUBOT.id) throw new Error("PR 2 did not switch to hubot");
    await call(desktop, "GET", `${route2}/review`, undefined, keyedHeaders(switched));

    // What that build's client saved, in the shapes before.
    await call(desktop, "PUT", "/api/ui-state/session", {
      tabs: [PR1, PR2],
      activeTab: PR2_KEY,
      tabActing: { [PR1_KEY]: OCTOCAT.id, [PR2_KEY]: HUBOT.id },
    });
    await call(desktop, "PUT", "/api/ui-state/pr/octo/smoke/2", {
      scope: "head",
      path: "README.md",
      dir: null,
      drafts: {
        "review-body|": OWNERLESS_REVIEW_BODY,
        [`review-body|${HUBOT.id}`]: UNSAVED_REVIEW_BODY,
        [REPLY_DRAFT_KEY]: REPLY_DRAFT,
      },
      draftMeta: { [REPLY_DRAFT_KEY]: { owner: HUBOT.id }, "review-body|": { owner: null } },
    });
    await call(desktop, "PUT", "/api/ui-state/global", {
      theme: "dark",
      browseIdentities: [OCTOCAT.id],
    });
  } finally {
    await desktop.stop();
  }
};

export const FIXTURES: readonly InstallFixture[] = [
  {
    name: "F0",
    commit: "e8f1963",
    contents:
      "The last build before identities: legacy auto gh settings (no settings file, a fingerprint on record), " +
      "a v2 session cache for PR 1 whose viewer part holds a pending review and a last review GitHub no longer reports, " +
      "a mark and a note on PR 1, a queued outbox comment, a file draft, " +
      "a two-tab strip in the shared global bucket (the shape from before per-instance strips), " +
      "and a second CLI instance's strip in its own session bucket, with no tab identities.",
    record: recordF0,
  },
  {
    name: "F1",
    commit: "cef5c55",
    contents:
      "A build with identities: two identities (octocat through gh, hubot with a token in the file keychain), " +
      "PR 1 marked, with a pending review in its viewer cache (no last review: the pinned build drops those fields " +
      "when it rewrites the viewer file after a review read), PR 2's tab switched to hubot, " +
      "a squash merge of PR 3 submitted and accepted by GitHub, still pending (a merge operation record), " +
      "an unsaved review body and a reply draft owned by hubot, a tab group with an excluded tab, " +
      "identity snapshots, the browse identity filter, and two instances writing one ui-state.json: " +
      "the desktop app's strip on github.com and a CLI strip on an Enterprise host, whose PR it opened there.",
    record: recordF1,
  },
  {
    name: "F2",
    commit: "597b005fc",
    contents:
      "The first build whose answers carry locators and identity keys beside the old names: " +
      "two identities (octocat through gh, hubot with a token in the file keychain), " +
      "PR 1 marked and PR 2's tab switched to hubot, both reached by the locator an answer gave " +
      "and with the identity named by its key, and ui-state saved in the shapes before: " +
      "a two-tab strip with each tab's identity by id, a review body saved with no identity beside " +
      "hubot's and a reply draft, and the browse identity filter.",
    record: recordF2,
  },
];
