import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { AuthPayload, PrActivityPayload, PrRefPayload } from "@purr/api-types";
import type { ReactNode } from "react";

import { resetAccountRevisionForTests, seedAuth, seedConnectivity } from "./test/hosts.ts";
import { PrRevisionProvider, OpenTabRevisionsProvider } from "./components/PrRevisionProvider.tsx";
import { SessionLedger } from "./components/SessionLedger.tsx";
import { SessionTelemetry } from "./components/SessionTelemetry.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { LucideProvider } from "lucide-react";
import { activityKey, checksKey, identityQueryKey, reviewKey } from "./queries/keys.ts";
import { identityRequestParam } from "./queries/identity.ts";
import { useUi } from "./store.ts";
import {
  emptyReview,
  GITHUB_CAPABILITIES,
  makeAuth,
  makeChecksPayload,
  makeReviewState,
  makeSession,
  resetUi,
} from "./test/fixtures.tsx";
import { renderWithData } from "./test/fixtures.tsx";
import { heldActivity, heldIdentities, listsFetch, type KnownPrs } from "./test/lists.ts";

const githubRef: PrRefPayload = {
  locator: "github:github.com:acme/api#10",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 10,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
};

const localHubotRef: PrRefPayload = {
  locator: "testlocal:acme/api#11",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 11,
  needsAccount: false,
  subjectsKey: "testlocal",
  webLinks: false,
};

const localOctocatRef: PrRefPayload = {
  locator: "testlocal:acme/api#12",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 12,
  needsAccount: false,
  subjectsKey: "testlocal",
  webLinks: false,
};

const mixedSubjectsAuth = (): AuthPayload =>
  makeAuth({
    login: "octocat",
    you: ["octocat", "hubot"],
    subjects: {
      github: ["octocat", "hubot", "team:acme/backend"],
      testlocal: ["octocat"],
    },
    identities: [
      {
        identityKey: "github:github.com:1",
        login: "octocat",
        source: "gh",
        status: "active",
        confirmed: true,
      },
      {
        identityKey: "github:github.com:2",
        login: "hubot",
        source: "app",
        status: "available",
        confirmed: true,
      },
    ],
  });

const makeClient = (auth: AuthPayload): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  seedConnectivity({
    online: true,
    since: "2026-01-01T00:00:00Z",
    outboxCount: 0,
    lastSync: null,
  });
  seedAuth(auth);
  return client;
};

const wrapperFor =
  (client: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <OpenTabRevisionsProvider>
          <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>
            {children}
          </LucideProvider>
        </OpenTabRevisionsProvider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );

describe("subjects classification per provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
    resetUi({ pr: null, tabs: [], identities: {}, lastSeen: {} });
  });

  it("classifies activity dots, strip rows and hovered tab card from payloads alone before any session opens", async () => {
    const auth = mixedSubjectsAuth();
    const client = makeClient(auth);
    const tabs = [githubRef, localHubotRef, localOctocatRef];
    resetUi({
      pr: null,
      tabs,
      lastSeen: {
        [githubRef.locator]: {
          seenAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-01T00:00:00Z",
          headOid: "h1",
        },
        [localHubotRef.locator]: {
          seenAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-01T00:00:00Z",
          headOid: "h2",
        },
        [localOctocatRef.locator]: {
          seenAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-01T00:00:00Z",
          headOid: "h3",
        },
      },
      identities: {
        [localHubotRef.locator]: {
          title: "Local hubot request",
          author: "alice",
          state: "OPEN",
          asOf: "2026-09-02T00:00:00Z",
        },
      },
    });

    const activity: Record<string, PrActivityPayload> = {
      [githubRef.locator]: {
        updatedAt: "2026-09-02T00:00:00Z",
        headOid: "h1",
        checksOverall: "none",
        events: [
          {
            type: "review_requested",
            at: "2026-09-02T00:00:00Z",
            login: "team:acme/backend",
          },
        ],
      },
      [localHubotRef.locator]: {
        updatedAt: "2026-09-02T00:00:00Z",
        headOid: "h2",
        checksOverall: "none",
        events: [{ type: "review_requested", at: "2026-09-02T00:00:00Z", login: "hubot" }],
      },
      [localOctocatRef.locator]: {
        updatedAt: "2026-09-02T00:00:00Z",
        headOid: "h3",
        checksOverall: "none",
        events: [{ type: "review_requested", at: "2026-09-02T00:00:00Z", login: "octocat" }],
      },
    };
    client.setQueryData(activityKey(tabs), heldActivity(activity));
    client.setQueryData(reviewKey(githubRef), emptyReview);
    client.setQueryData(reviewKey(localHubotRef), emptyReview);
    client.setQueryData(
      checksKey(githubRef),
      makeChecksPayload({
        prState: "OPEN",
        review: makeReviewState({
          decision: "requested",
          awaiting: ["team:acme/backend"],
        }),
      }),
    );
    client.setQueryData(
      checksKey(localHubotRef),
      makeChecksPayload({
        prState: "OPEN",
        review: makeReviewState({
          decision: "requested",
          awaiting: ["hubot"],
        }),
      }),
    );

    render(<SessionLedger variant="popover" activePr={null} onActivatePr={() => {}} />, {
      wrapper: wrapperFor(client),
    });

    const ghRow = document.querySelector(`[data-session-key="${githubRef.locator}"]`)!;
    const localHubotRow = document.querySelector(`[data-session-key="${localHubotRef.locator}"]`)!;
    const localOctoRow = document.querySelector(`[data-session-key="${localOctocatRef.locator}"]`)!;

    expect(ghRow.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe("review-requested");
    expect(localHubotRow.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe("activity");
    expect(localOctoRow.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe(
      "review-requested",
    );

    // Hovering the local row renders its TabCard with court classified by testlocal's subjects,
    // not GitHub's `hubot`.
    const trigger = localHubotRow.querySelector("button[data-session-list-row]")!;
    fireEvent.mouseEnter(trigger);
    fireEvent.focus(trigger);
    await waitFor(() => expect(document.querySelector("[data-tab-card]")).not.toBeNull());
    const cardText = document.querySelector("[data-tab-card]")?.textContent ?? "";
    expect(cardText).not.toContain("your court");
    expect(cardText).toContain("hubot's court");
    fireEvent.mouseLeave(trigger);

    const ghTrigger = ghRow.querySelector("button[data-session-list-row]")!;
    fireEvent.mouseEnter(ghTrigger);
    fireEvent.focus(ghTrigger);
    await waitFor(() =>
      expect(document.querySelector("[data-tab-card]")?.textContent ?? "").toContain("your court"),
    );
  });

  it("classifies Toolbar court per provider's subjects", () => {
    const auth = mixedSubjectsAuth();
    const client = makeClient(auth);
    const review = {
      ...emptyReview,
    };

    // 1. GitHub PR requesting a team that octocat/hubot belong to -> Your court
    resetUi({ pr: githubRef, tabs: [githubRef] });
    const sessionGh = makeSession({
      repo: githubRef.repoPath,
      ref: githubRef,
      viewerLogin: "octocat",
      pr: {
        ...makeSession().pr,
        number: githubRef.number,
        author: "alice",
        review: makeReviewState({ decision: "requested", awaiting: ["team:acme/backend"] }),
      },
    });
    const { unmount } = renderWithData(<Toolbar />, {
      client,
      session: sessionGh,
      review,
      checks: makeChecksPayload({
        review: makeReviewState({ decision: "requested", awaiting: ["team:acme/backend"] }),
      }),
    });
    const ghChip = document.querySelector("[data-court-chip]");
    expect(ghChip?.getAttribute("data-yours")).toBe("true");
    unmount();

    // 2. Local PR requesting GitHub identity `hubot` -> NOT Your court
    resetUi({ pr: localHubotRef, tabs: [localHubotRef] });
    const sessionLocalHubot = makeSession({
      repo: localHubotRef.repoPath,
      ref: localHubotRef,
      viewerLogin: "octocat",
      pr: {
        ...makeSession().pr,
        number: localHubotRef.number,
        author: "alice",
        review: makeReviewState({ decision: "requested", awaiting: ["hubot"] }),
      },
    });
    const localRender = renderWithData(<Toolbar />, {
      client: makeClient(auth),
      session: sessionLocalHubot,
      review,
      checks: makeChecksPayload({
        review: makeReviewState({ decision: "requested", awaiting: ["hubot"] }),
      }),
    });
    const localHubotChip = document.querySelector("[data-court-chip]");
    expect(localHubotChip?.getAttribute("data-yours")).toBeNull();
    localRender.unmount();

    // 3. Local PR requesting local viewer `octocat` -> Your court
    resetUi({ pr: localOctocatRef, tabs: [localOctocatRef] });
    const sessionLocalOcto = makeSession({
      repo: localOctocatRef.repoPath,
      ref: localOctocatRef,
      viewerLogin: "octocat",
      pr: {
        ...makeSession().pr,
        number: localOctocatRef.number,
        author: "alice",
        review: makeReviewState({ decision: "requested", awaiting: ["octocat"] }),
      },
    });
    renderWithData(<Toolbar />, {
      client: makeClient(auth),
      session: sessionLocalOcto,
      review,
      checks: makeChecksPayload({
        review: makeReviewState({ decision: "requested", awaiting: ["octocat"] }),
      }),
    });
    const localOctoChip = document.querySelector("[data-court-chip]");
    expect(localOctoChip?.getAttribute("data-yours")).toBe("true");
  });

  it("adopts ref metadata from the activity/identity batch onto a restored tab missing subjectsKey", async () => {
    const auth = mixedSubjectsAuth();
    const legacyRestoredLocal: PrRefPayload = {
      locator: localHubotRef.locator,
      repoPath: localHubotRef.repoPath,
      repoName: localHubotRef.repoName,
      repoOwner: localHubotRef.repoOwner,
      number: localHubotRef.number,
    };
    const activityAnswer: Record<string, PrActivityPayload> = {
      [localHubotRef.locator]: {
        updatedAt: "2026-09-02T00:00:00Z",
        headOid: "h2",
        checksOverall: "none",
        events: [{ type: "review_requested", at: "2026-09-02T00:00:00Z", login: "hubot" }],
        ref: localHubotRef,
      },
    };
    const identityAnswer: KnownPrs = {
      identities: {},
      remote: { status: "ok", remaining: null },
    };
    vi.stubGlobal(
      "fetch",
      listsFetch(
        vi.fn((input: RequestInfo | URL) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.startsWith("/api/lists/activity")) {
            return Promise.resolve(
              new Response(JSON.stringify(activityAnswer), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (url.startsWith("/api/lists/identity")) {
            return Promise.resolve(
              new Response(JSON.stringify(identityAnswer), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({ capabilities: GITHUB_CAPABILITIES }), { status: 200 }),
          );
        }),
      ),
    );

    const client = makeClient(auth);
    resetUi({
      pr: null,
      tabs: [legacyRestoredLocal],
      lastSeen: {
        [localHubotRef.locator]: {
          seenAt: "2026-09-01T00:00:00Z",
          updatedAt: "2026-09-01T00:00:00Z",
          headOid: "h2",
        },
      },
    });
    // Seed identity query so it doesn't stay pending
    client.setQueryData(
      identityQueryKey(identityRequestParam([localHubotRef.locator])),
      heldIdentities(identityAnswer),
    );

    render(
      <>
        <SessionTelemetry />
        <SessionLedger variant="band" activePr={null} onActivatePr={() => {}} />
      </>,
      { wrapper: wrapperFor(client) },
    );

    // Before the batch settles, the restored tab has no subjectsKey and reads as GitHub's `youOf`.
    await act(async () => {
      await Promise.resolve();
    });

    await waitFor(() => {
      const row = document.querySelector(`[data-session-key="${localHubotRef.locator}"]`);
      expect(row?.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe("activity");
    });
    expect(useUi.getState().tabs[0]).toEqual(localHubotRef);
  });
});

describe("external navigation gating via webLinks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
    resetUi({ pr: null, tabs: [], identities: {} });
  });

  it("offers external github.com links only on a GitHub tab, never on a local tab with the same repo and number (loading and loaded)", () => {
    const auth = makeAuth({ webOrigin: "https://github.com" });
    const sameRepoLocal: PrRefPayload = {
      locator: "testlocal:acme/api#10",
      repoPath: "acme/api",
      repoName: "api",
      repoOwner: "acme",
      number: 10,
      needsAccount: false,
      subjectsKey: "testlocal",
      webLinks: false,
    };

    // 1. Loading (no session cached yet, title comes from identities snapshot)
    const loadingIdentities = {
      [githubRef.locator]: {
        title: "Shared title",
        state: "OPEN" as const,
        asOf: "2026-09-02T00:00:00Z",
      },
      [sameRepoLocal.locator]: {
        title: "Shared title",
        state: "OPEN" as const,
        asOf: "2026-09-02T00:00:00Z",
      },
    };

    resetUi({ pr: sameRepoLocal, tabs: [sameRepoLocal, githubRef], identities: loadingIdentities });
    const localLoading = render(<Toolbar />, { wrapper: wrapperFor(makeClient(auth)) });
    expect(document.querySelectorAll("a[href]")).toHaveLength(0);
    expect(document.querySelector("[data-pr-title]")?.tagName.toLowerCase()).toBe("span");
    localLoading.unmount();

    resetUi({ pr: githubRef, tabs: [sameRepoLocal, githubRef], identities: loadingIdentities });
    const ghLoading = render(<Toolbar />, { wrapper: wrapperFor(makeClient(auth)) });
    const ghLoadingLink = document.querySelector<HTMLAnchorElement>("a[data-pr-title]");
    expect(ghLoadingLink?.getAttribute("href")).toBe("https://github.com/acme/api/pull/10");
    ghLoading.unmount();

    // 2. Loaded
    resetUi({ pr: sameRepoLocal, tabs: [sameRepoLocal, githubRef], identities: loadingIdentities });
    const localLoaded = renderWithData(<Toolbar />, {
      client: makeClient(auth),
      session: makeSession({
        repo: sameRepoLocal.repoPath,
        ref: sameRepoLocal,
        pr: {
          ...makeSession().pr,
          number: sameRepoLocal.number,
          // Even a URL a payload supplies is not linked: a local change has no web page.
          url: "https://github.com/acme/api/pull/10",
          title: "Shared title",
        },
      }),
      review: emptyReview,
    });
    expect(document.querySelectorAll("a[href]")).toHaveLength(0);
    localLoaded.unmount();

    resetUi({ pr: githubRef, tabs: [sameRepoLocal, githubRef], identities: loadingIdentities });
    renderWithData(<Toolbar />, {
      client: makeClient(auth),
      session: makeSession({
        repo: githubRef.repoPath,
        ref: githubRef,
        pr: {
          ...makeSession().pr,
          number: githubRef.number,
          url: "https://github.com/acme/api/pull/10",
          title: "Shared title",
        },
      }),
      review: emptyReview,
    });
    expect(
      document.querySelector<HTMLAnchorElement>("a[data-pr-title]")?.getAttribute("href"),
    ).toBe("https://github.com/acme/api/pull/10");
  });
});
