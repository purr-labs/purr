// The client half of the upgrade journey (`test/upgradeJourney.test.ts`): what this
// build's server answers right after it launched on an install recorded by an older
// purr (`test/fixtures/installs/<name>/migrated.json`, which the journey checks against
// the live server), fed to the real store and query layer at boot. The tabs, groups,
// active file, drafts, identity snapshots and remembered tab identities must come back
// as the older build left them.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrRefPayload } from "@purr/api-types";

import { scoped } from "./test/scopes.ts";
import f0 from "../../test/fixtures/installs/F0/migrated.json";
import f1 from "../../test/fixtures/installs/F1/migrated.json";
import f2 from "../../test/fixtures/installs/F2/migrated.json";

/** The server's own locator for a smoke PR, as the recorded answers carry it. */
const key = (number: number): string => `github:github.com:octo/smoke#${number}`;
const pr = (number: number): PrRefPayload =>
  scoped({
    host: "github.com",
    locator: key(number),
    repoPath: "octo/smoke",
    repoName: "smoke",
    repoOwner: "octo",
    number,
  });
/** The server's identity key for a recorded user id. */
const identityKey = (userId: string): string => `github:github.com:${userId}`;
/** The PR a request path names, by its (encoded) locator segment. */
const prOfPath = (path: string, tail: RegExp): string | undefined => {
  const match = new RegExp(`^/api/pr/([^/]+)/${tail.source}`).exec(path);
  return match ? decodeURIComponent(match[1]!) : undefined;
};
const actingPathOf = (number: number): string =>
  `/api/pr/${encodeURIComponent(key(number))}/acting`;

/** The recorded answers, sent as they are: JSON widens their literals, so only what the stub reads is typed. */
interface Migrated {
  uiState: unknown;
  acting: Record<string, { identityKey: string }>;
  session: Record<string, unknown>;
}

/** Every request the client sent: its path and its `X-Purr-Identity`. */
const sent: { path: string; identity: string | null }[] = [];

/**
 * Reloads the module graph with the migrated answers as the server, as a relaunched
 * window boots: the ui-state read first, then the store, which restores from it.
 */
const boot = async (migrated: Migrated) => {
  sent.length = 0;
  location.hash = "";
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const identity = new Headers(init?.headers).get("X-Purr-Identity");
      sent.push({ path, identity });
      if (path === "/api/ui-state") {
        return Promise.resolve(new Response(JSON.stringify(migrated.uiState)));
      }
      // A tab an older build saved carries no provider metadata: the server reads its
      // locator, as it reads any GitHub PR's.
      if (path === "/api/prs/resolve") {
        const body = typeof init?.body === "string" ? init.body : "";
        const number = Number(/#(\d+)"/.exec(body)?.[1]);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ref: { ...pr(number), needsAccount: true, subjectsKey: "github", webLinks: true },
            }),
          ),
        );
      }
      const acting = prOfPath(path, /acting$/);
      const answer = acting ? migrated.acting[acting] : undefined;
      if (answer) {
        return Promise.resolve(
          new Response(JSON.stringify({ ...answer, revision: `rev-${answer.identityKey}.1` })),
        );
      }
      const session = prOfPath(path, /session(\?|$)/);
      const restored = session ? migrated.session[session] : undefined;
      if (restored) return Promise.resolve(new Response(JSON.stringify(restored)));
      return Promise.reject(new Error(`unexpected fetch: ${path}`));
    }),
  );
  const uiState = await import("./lib/uiState.ts");
  await uiState.loadUiState();
  const store = await import("./store.ts");
  const acting = await import("./queries/acting.ts");
  const { sessionQuery } = await import("./queries/session.ts");
  const { queryClient } = await import("./queryClient.ts");
  return { uiState, store, acting, sessionQuery, queryClient };
};

/** Each tab's identity snapshot, as the store holds it: title and time. */
const snapshotsOf = (identities: Record<string, { title?: string; asOf?: string } | undefined>) =>
  Object.fromEntries(
    Object.entries(identities).map(([k, v]) => [k, { title: v?.title, asOf: v?.asOf }]),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  location.hash = "";
});

describe("a window relaunched on an upgraded install", () => {
  it("restores F0's strip, adopted from the shared bucket, on its file and draft", async () => {
    const { store, acting, sessionQuery, queryClient } = await boot(f0);
    const state = store.useUi.getState();
    expect(state.tabs).toEqual([pr(1), pr(2)]);
    expect(state.pr).toEqual(pr(1));
    expect(state.path).toBe("src/widget.ts");
    expect(state.drafts).toEqual({ "file|src/widget.ts": "Half-written thought about the widget" });
    // From before tabs had identities: none remembered, none snapshotted, no groups.
    expect(state.tabActing).toEqual({});
    expect(state.identities).toEqual({});
    expect(state.tabGroups).toEqual([]);

    // The tab names no identity on its first acting request; the server's answer binds it.
    const answer = await queryClient.fetchQuery(acting.actingQuery(pr(1)));
    expect(answer.identityKey).toBe(identityKey("U_octocat"));
    expect(sent.find((r) => r.path === actingPathOf(1))?.identity).toBeNull();

    // The active tab's session, as the server restored it from the cache.
    const session = await queryClient.fetchQuery(sessionQuery(pr(1), answer.revision));
    const restored = f0.session["github:github.com:octo/smoke#1"];
    expect(session.snapshotId).toBe(restored.snapshotId);
    expect(session.head).toBe(restored.head);
    expect(session.lastReview?.reviewedOid).toBe(restored.lastReview.reviewedOid);
    expect(session.viewerLogin).toBe("octocat");
  });

  it("restores F1's strip, groups, snapshots, drafts and tab identities", async () => {
    const { store, uiState, acting, sessionQuery, queryClient } = await boot(f1);
    const state = store.useUi.getState();
    expect(state.tabs).toEqual([pr(1), pr(2), pr(3)]);
    expect(state.pr).toEqual(pr(1));
    expect(state.tabGroups.map((g) => [g.name, g.keys, g.excluded])).toEqual([
      ["Widget work", [key(1), key(2)], [key(3)]],
    ]);
    expect(Object.keys(state.identities).toSorted()).toEqual([key(1), key(2), key(3)]);
    expect(snapshotsOf(state.identities)).toEqual(f1.uiState.session.tabIdentities);
    expect(state.tabActing).toEqual({
      [key(1)]: identityKey("U_octocat"),
      [key(2)]: identityKey("U_hubot"),
      [key(3)]: identityKey("U_octocat"),
    });
    expect(uiState.readGlobal().browseIdentities).toEqual([identityKey("U_hubot")]);

    // PR 2's unsaved review body, hubot's, comes back when its tab is shown.
    store.openTab(pr(2));
    const onPr2 = store.useUi.getState();
    expect(onPr2.pr).toEqual(pr(2));
    expect(onPr2.path).toBe("README.md");
    expect(onPr2.drafts).toEqual({
      [`review-body|${identityKey("U_hubot")}`]: "Looks fine, but say why in the README too.",
      "reply|PRRT_readme": "Agreed, I will say why.",
    });
    expect(onPr2.draftMeta).toEqual({ "reply|PRRT_readme": { owner: identityKey("U_hubot") } });

    // The restored tab names its remembered identity before the server has bound it.
    const answer = await queryClient.fetchQuery(acting.actingQuery(pr(2)));
    expect(answer.identityKey).toBe(identityKey("U_hubot"));
    expect(sent.find((r) => r.path === actingPathOf(2))?.identity).toBe(identityKey("U_hubot"));

    // PR 1's session, as the server restored it from the cache.
    const octocat = await queryClient.fetchQuery(acting.actingQuery(pr(1)));
    const session = await queryClient.fetchQuery(sessionQuery(pr(1), octocat.revision));
    const restored = f1.session["github:github.com:octo/smoke#1"];
    expect(session.snapshotId).toBe(restored.snapshotId);
    expect(session.head).toBe(restored.head);
    expect(session.viewerLogin).toBe("octocat");
  });
  it("restores F2's strip on PR 2, with the review body saved with no identity beside hubot's", async () => {
    const { store, uiState, acting, queryClient } = await boot(f2);
    const state = store.useUi.getState();
    expect(state.tabs).toEqual([pr(1), pr(2)]);
    expect(state.pr).toEqual(pr(2));
    expect(state.path).toBe("README.md");
    expect(state.tabActing).toEqual({
      [key(1)]: identityKey("U_octocat"),
      [key(2)]: identityKey("U_hubot"),
    });
    expect(uiState.readGlobal().browseIdentities).toEqual([identityKey("U_octocat")]);
    expect(state.drafts).toEqual({
      "review-body|": "Saved before anyone signed in.",
      [`review-body|${identityKey("U_hubot")}`]: "Looks fine, but say why in the README too.",
      "reply|PRRT_readme": "Agreed, I will say why.",
    });
    // Metadata naming no owner carries nothing for the client.
    expect(state.draftMeta).toEqual({ "reply|PRRT_readme": { owner: identityKey("U_hubot") } });

    const answer = await queryClient.fetchQuery(acting.actingQuery(pr(2)));
    expect(answer.identityKey).toBe(identityKey("U_hubot"));
    expect(sent.find((r) => r.path === actingPathOf(2))?.identity).toBe(identityKey("U_hubot"));
  });
});
