import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BlobPayload,
  CommitDetailPayload,
  PrRefPayload,
  SessionPayload,
  UserProfilePayload,
} from "@purr/api-types";
import { plainQuery } from "@purr/search-query";
import { ApiError } from "../api.ts";
import { moveFile, openCommitSession } from "../actions.ts";
import { CommitViewer } from "../components/CommitViewer.tsx";
import { HovercardBody } from "../components/Hovercard.tsx";
import { GLOBAL_READ_SCOPE, prReadScope, repoReadPath } from "../lib/prRef.ts";
import { commitTabScope, ReadScopeProvider, useReadScope } from "../lib/readScope.tsx";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { capabilitiesWithout, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { repoFileBlameQuery } from "./blame.ts";
import { repoBlobQuery } from "./blob.ts";
import { repoCommitDetailQuery, repoCommitDiffQuery, repoNextCommitQuery } from "./commits.ts";
import { repoDefinitionQuery } from "./definition.ts";
import { repoHighlightBulkQuery, repoHighlightQuery } from "./highlight.ts";
import { highlightSnippetQuery } from "./highlightSnippets.ts";
import { repoHistoryQuery } from "./history.ts";
import { repoBlobKey, repoCommitDetailKey, sessionKey, userProfileKey } from "./keys.ts";
import { lineBeforeQuery } from "./lineBefore.ts";
import { repoLineHistoryQuery, repoLineHistoryStepQuery } from "./lineHistory.ts";
import { repoBlobLinesQuery } from "./lines.ts";
import { repoMoveComparisonQuery, repoMovesQuery } from "./moves.ts";
import { repoRabbitHoleQuery } from "./rabbitHole.ts";
import { REPO_MISMATCH_MESSAGE } from "./repoRead.ts";
import { repoSearchQuery } from "./search.ts";
import { cachedActiveFileSymbols, repoSymbolsQuery } from "./symbols.ts";
import { useMentionable } from "./mentions.ts";
import { userProfileQuery, useUserProfile } from "./userProfile.ts";

const prA: PrRefPayload = {
  ...fixtureRef,
  locator: "github:github.com:octo/smoke#1",
  repoPath: "octo/smoke",
  repoOwner: "octo",
  repoName: "smoke",
  number: 1,
};

const prB: PrRefPayload = {
  ...fixtureRef,
  locator: "github:github.com:octo/smoke#2",
  repoPath: "octo/smoke",
  repoOwner: "octo",
  repoName: "smoke",
  number: 2,
};

const localSameDisplay: PrRefPayload = {
  ...fixtureRef,
  locator: "local:sandbox:1",
  repoPath: "octo/smoke",
  repoOwner: "octo",
  repoName: "smoke",
  number: 1,
};

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const urlOf = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

const wrapper = ({ children }: { children: ReactNode }): ReactNode => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

describe("PR-scoped reads, commit tab scope, repo-mismatch and profiles", () => {
  beforeEach(() => {
    queryClient.clear();
    resetAccountRevisionForTests();
    resetUi({ pr: null, tabs: [], activeCommit: null, commitTabs: [] });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("only explicit global scope builds /api/hosts/<host>/repos/...; PR scope always builds /api/pr/<locator>/repo/...", () => {
    expect(repoReadPath(GLOBAL_READ_SCOPE, "octo/smoke")).toBe(
      "/api/hosts/github.com/repos/octo/smoke",
    );
    expect(repoReadPath(prReadScope(prA), "octo/smoke")).toBe(
      `/api/pr/${encodeURIComponent(prA.locator)}/repo/octo/smoke`,
    );
    expect(repoReadPath(prReadScope(prA), "other/repo")).toBe(
      `/api/pr/${encodeURIComponent(prA.locator)}/repo/other/repo`,
    );
  });

  it("routes every PR-scoped repo read through /api/pr/<locator>/repo/... and never a server's own route", async () => {
    const scope = prReadScope(prA);
    const prefix = `/api/pr/${encodeURIComponent(prA.locator)}/repo/octo/smoke`;
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const href = urlOf(input);
        urls.push(href);
        if (href.includes("/line-history?")) {
          return new Response(`${JSON.stringify({ kind: "end", reason: "eof" })}\n`, {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          });
        }
        if (href.includes("/highlight/snippets")) {
          return jsonRes({ snippets: [{ status: "plain" }] });
        }
        if (href.includes("/highlight/bulk")) {
          return jsonRes({ sides: [{ blob: "b1", language: "ts", lines: ["x"] }] });
        }
        if (href.includes("/next")) return jsonRes({ next: null });
        return jsonRes({});
      }),
    );

    await queryClient.fetchQuery(repoFileBlameQuery(scope, "octo/smoke", "a.ts", "head"));
    await queryClient.fetchQuery(repoBlobQuery(scope, "octo/smoke", "a.ts", "head"));
    await queryClient.fetchQuery(repoNextCommitQuery(scope, "octo/smoke", "c1"));
    await queryClient.fetchQuery(repoCommitDetailQuery(scope, "octo/smoke", "c1"));
    await queryClient.fetchQuery(repoCommitDiffQuery(scope, "octo/smoke", "c1", "a.ts", false));
    await queryClient.fetchQuery(
      repoDefinitionQuery(scope, "octo/smoke", {
        commit: "c1",
        scope: "head",
        path: "a.ts",
        line: 1,
        column: 0,
      }),
    );
    await queryClient.fetchQuery(repoHighlightQuery(scope, "octo/smoke", "b1", "c1", "a.ts"));
    await queryClient.fetchQuery(
      repoHighlightBulkQuery(scope, "octo/smoke", [{ blob: "b1", rev: "c1", path: "a.ts" }]),
    );
    await queryClient.fetchQuery(
      highlightSnippetQuery({ kind: "repo", scope, repoPath: "octo/smoke" }, "ts", "const x = 1;"),
    );
    await queryClient.fetchQuery(repoHistoryQuery(scope, "octo/smoke", "a.ts", "c1"));
    await queryClient.fetchQuery(
      lineBeforeQuery({
        scope,
        repoPath: "octo/smoke",
        rev: "c1",
        path: "a.ts",
        line: 1,
        history: "full",
      }),
    );
    await queryClient.fetchQuery(
      repoLineHistoryStepQuery(scope, "octo/smoke", "w1", false, 0, "c1"),
    );
    await queryClient.fetchQuery(
      repoLineHistoryQuery(
        scope,
        "octo/smoke",
        { rev: "c1", path: "a.ts", line: 1, side: "RIGHT" },
        { deep: false, ws: "show", ignored: "collapse" },
        0,
        null,
      ),
    );
    await queryClient.fetchQuery(repoBlobLinesQuery(scope, "octo/smoke", "c1", "a.ts", 1, 10));
    await queryClient.fetchQuery(repoMovesQuery(scope, "octo/smoke", "c1"));
    await queryClient.fetchQuery(
      repoMoveComparisonQuery(scope, "octo/smoke", "c1", "m1", "b", "h"),
    );
    await queryClient.fetchQuery(
      repoRabbitHoleQuery(scope, "octo/smoke", {
        commit: "c1",
        scope: "head",
        path: "a.ts",
        line: 1,
        column: 0,
      }),
    );
    await queryClient.fetchQuery(
      repoSearchQuery(scope, "octo/smoke", "c1", "first", {
        query: plainQuery("foo"),
        mode: "diff",
        ctx: 3,
        scope: "head",
        include: "",
        exclude: "",
        hideWhitespace: false,
      }),
    );
    await queryClient.fetchQuery(repoSymbolsQuery(scope, "octo/smoke", "c1", "a.ts"));

    expect(urls.length).toBe(19);
    for (const u of urls) {
      expect(u.startsWith(prefix)).toBe(true);
      expect(u.startsWith("/api/hosts/")).toBe(false);
    }
  });

  it("refreshes canonical repo on repo-mismatch and fails with repo-mismatch message without falling back to global", async () => {
    const scope = prReadScope(prA);
    const prPrefix = `/api/pr/${encodeURIComponent(prA.locator)}`;
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const href = urlOf(input);
        urls.push(href);
        if (href === `${prPrefix}/session`) {
          return jsonRes(makeSession({ ref: prA, repo: "octo/smoke" }));
        }
        return jsonRes({ error: "not this change's repo", code: "repo-mismatch" }, 400);
      }),
    );

    let caught: unknown;
    try {
      await queryClient.fetchQuery(repoBlobQuery(scope, "other/repo", "a.ts", "head"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    if (!(caught instanceof ApiError)) throw new Error("expected ApiError");
    expect(caught.code).toBe("repo-mismatch");
    expect(caught.message).toBe(REPO_MISMATCH_MESSAGE);
    expect(urls).toEqual([
      `${prPrefix}/repo/other/repo/blob?path=a.ts&rev=head`,
      `${prPrefix}/session`,
    ]);
    expect(urls.some((u) => u.startsWith("/api/hosts/"))).toBe(false);
  });

  it("retries once under the renamed canonical repository when session refresh reveals a rename", async () => {
    const scope = prReadScope(prA);
    const prPrefix = `/api/pr/${encodeURIComponent(prA.locator)}`;
    queryClient.setQueryData<SessionPayload>(
      sessionKey(prA),
      makeSession({ ref: prA, repo: "octo/smoke" }),
    );
    const urls: string[] = [];
    const blob: BlobPayload = {
      owner: "octo",
      repo: "smoke-renamed",
      rev: "head",
      oid: "1".repeat(40),
      path: "a.ts",
      content: "ok\n",
      lines: ["ok"],
      totalLines: 1,
      binary: false,
      size: 3,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const href = urlOf(input);
        urls.push(href);
        if (href === `${prPrefix}/session`) {
          return jsonRes(
            makeSession({
              ref: { ...prA, repoPath: "octo/smoke-renamed", repoName: "smoke-renamed" },
              repo: "octo/smoke-renamed",
            }),
          );
        }
        if (href === `${prPrefix}/repo/octo/smoke/blob?path=a.ts&rev=head`) {
          return jsonRes({ error: "renamed", code: "repo-mismatch" }, 400);
        }
        if (href === `${prPrefix}/repo/octo/smoke-renamed/blob?path=a.ts&rev=head`) {
          return jsonRes(blob);
        }
        return jsonRes({ error: "unexpected" }, 500);
      }),
    );

    const res = await queryClient.fetchQuery(repoBlobQuery(scope, "octo/smoke", "a.ts", "head"));
    expect(res).toMatchObject({ content: "ok\n" });
    expect(urls).toEqual([
      `${prPrefix}/repo/octo/smoke/blob?path=a.ts&rev=head`,
      `${prPrefix}/session`,
      `${prPrefix}/repo/octo/smoke-renamed/blob?path=a.ts&rev=head`,
    ]);
    expect(urls.some((u) => u.startsWith("/api/hosts/"))).toBe(false);
  });

  it("opens two distinct commit tabs when two changes open the same commit, and keeps scopes after closing origin PR", async () => {
    const oid = "a".repeat(40);
    resetUi({ pr: prA, tabs: [prA, prB], routeSettled: true });
    openCommitSession("octo/smoke", oid, "src/a.ts");
    const tabA = useUi.getState().activeCommit!;
    expect(commitTabScope(tabA)).toEqual(prReadScope(prA));

    // Switch to PR B and open the exact same (repoPath, oid).
    useUi.setState({ pr: prB, activeCommit: null });
    openCommitSession("octo/smoke", oid, "src/a.ts");
    const tabB = useUi.getState().activeCommit!;
    expect(commitTabScope(tabB)).toEqual(prReadScope(prB));
    expect(tabB.tab).not.toBe(tabA.tab);
    expect(useUi.getState().commitTabs).toHaveLength(2);

    // Re-opening from PR A deduplicates onto tabA, not tabB.
    useUi.setState({ pr: prA, activeCommit: null });
    openCommitSession("octo/smoke", oid, "src/a.ts");
    expect(useUi.getState().activeCommit?.tab).toBe(tabA.tab);
    expect(useUi.getState().commitTabs).toHaveLength(2);

    // Close PR A's tab: tabB still reads through PR B, and tabA stays scoped to PR A (never global).
    useUi.setState({ tabs: [prB], pr: prB, activeCommit: tabB });
    expect(commitTabScope(tabA)).toEqual(prReadScope(prA));
    expect(commitTabScope(tabB)).toEqual(prReadScope(prB));

    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const href = urlOf(input);
        urls.push(href);
        return jsonRes({
          owner: "octo",
          repo: "smoke",
          oid,
          short: oid.slice(0, 7),
          parents: ["b".repeat(40)],
          parent: "b".repeat(40),
          author: "octocat",
          authorTime: "2026-01-01T00:00:00Z",
          subject: "msg",
          body: "",
          files: [],
          churn: {
            handwritten: { additions: 0, deletions: 0 },
            generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
            suffixes: [],
          },
        } satisfies CommitDetailPayload);
      }),
    );

    render(<CommitViewer commit={tabB} />, { wrapper });
    await waitFor(() => {
      expect(
        urls.some((u) =>
          u.startsWith(`/api/pr/${encodeURIComponent(prB.locator)}/repo/octo/smoke/`),
        ),
      ).toBe(true);
    });
    expect(urls.some((u) => u.startsWith("/api/hosts/"))).toBe(false);
  });

  it("keys imperative cache reads (moveFile, cachedActiveFileSymbols) by commit tab scope", () => {
    const oid = "c".repeat(40);
    const tabA = { repoPath: "octo/smoke", oid, path: "a.ts", tab: "tA", scope: prReadScope(prA) };
    const tabB = { repoPath: "octo/smoke", oid, path: "a.ts", tab: "tB", scope: prReadScope(prB) };
    const detailOf = (secondFile: string): CommitDetailPayload => ({
      owner: "octo",
      repo: "smoke",
      oid,
      short: oid.slice(0, 7),
      parents: ["d".repeat(40)],
      parent: "d".repeat(40),
      author: "octocat",
      authorTime: "2026-01-01T00:00:00Z",
      subject: "msg",
      body: "",
      files: [
        {
          path: "a.ts",
          oldPath: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          blob: "b1",
          reviewed: false,
          generated: false,
        },
        {
          path: secondFile,
          oldPath: secondFile,
          status: "modified",
          additions: 1,
          deletions: 0,
          blob: "b2",
          reviewed: false,
          generated: false,
        },
      ],
      churn: {
        handwritten: { additions: 2, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    });
    queryClient.setQueryData(
      repoCommitDetailKey(prReadScope(prA), "octo/smoke", oid),
      detailOf("from-a.ts"),
    );
    queryClient.setQueryData(
      repoCommitDetailKey(prReadScope(prB), "octo/smoke", oid),
      detailOf("from-b.ts"),
    );
    queryClient.setQueryData(
      repoSymbolsQuery(prReadScope(prA), "octo/smoke", oid, "a.ts").queryKey,
      {
        oldOutline: null,
        newOutline: null,
        changed: [],
        formattingOnlyRuns: [],
      },
    );

    resetUi({ pr: prA, activeCommit: tabB, commitTabs: [tabA, tabB] });
    // Even though `pr` is prA, activeCommit is scoped to prB, so moveFile reads prB's detail.
    moveFile(1);
    expect(useUi.getState().activeCommit?.path).toBe("from-b.ts");
    // cachedActiveFileSymbols for tabB must not see tabA's cached entry.
    expect(cachedActiveFileSymbols(useUi.getState(), "a.ts")).toBeUndefined();
  });

  it("isolates profile, repo-read and placeholder keys between a local change and a GitHub PR with the same display repo", () => {
    const ghScope = prReadScope(prA);
    const localScope = prReadScope(localSameDisplay);
    expect(userProfileKey(ghScope, "octocat")).not.toEqual(userProfileKey(localScope, "octocat"));
    expect(userProfileKey(ghScope, "octocat")).not.toEqual(
      userProfileKey(GLOBAL_READ_SCOPE, "octocat"),
    );
    expect(repoBlobKey(ghScope, "octo/smoke", "a.ts", "head")).not.toEqual(
      repoBlobKey(localScope, "octo/smoke", "a.ts", "head"),
    );
  });

  it("reads PR-scoped hovercard profile via /api/pr/<locator>/user/<login> and renders login-only on 404 unsupported", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const href = urlOf(input);
        urls.push(href);
        if (href === `/api/pr/${encodeURIComponent(localSameDisplay.locator)}/user/alice`) {
          return jsonRes({ error: "unsupported", code: "unsupported" }, 404);
        }
        if (href === `/api/pr/${encodeURIComponent(prA.locator)}/user/alice`) {
          return jsonRes({
            login: "alice",
            name: "Alice GH",
            bio: "Bio",
            avatarUrl: "https://avatars.githubusercontent.com/u/1",
          } satisfies UserProfilePayload);
        }
        return jsonRes({ error: "unexpected" }, 500);
      }),
    );

    const localWrap = ({ children }: { children: ReactNode }): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <ReadScopeProvider scope={prReadScope(localSameDisplay)}>{children}</ReadScopeProvider>
      </QueryClientProvider>
    );
    const { container } = render(<HovercardBody subject={{ login: "alice" }} />, {
      wrapper: localWrap,
    });
    await waitFor(() => {
      expect(urls).toEqual([`/api/pr/${encodeURIComponent(localSameDisplay.locator)}/user/alice`]);
    });
    await waitFor(() => {
      expect(screen.getByText("@alice")).toBeTruthy();
    });
    expect(container.querySelector("a[data-hovercard-login]")).toBeNull();
    expect(container.textContent).not.toContain("Alice GH");

    // Global surface explicitly provides GLOBAL_READ_SCOPE even while a PR is routed.
    resetUi({ pr: prA, routeSettled: true });
    const globalWrap = ({ children }: { children: ReactNode }): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <ReadScopeProvider scope={GLOBAL_READ_SCOPE}>{children}</ReadScopeProvider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useReadScope(), { wrapper: globalWrap });
    expect(result.current).toEqual(GLOBAL_READ_SCOPE);

    // GitHub PR scope reads through /api/pr/<locator>/user/alice.
    const ghWrap = ({ children }: { children: ReactNode }): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <ReadScopeProvider scope={prReadScope(prA)}>{children}</ReadScopeProvider>
      </QueryClientProvider>
    );
    const profileHook = renderHook(() => useUserProfile("alice"), { wrapper: ghWrap });
    await waitFor(() => {
      expect(profileHook.result.current.data?.name).toBe("Alice GH");
    });
    expect(urls).toContain(`/api/pr/${encodeURIComponent(prA.locator)}/user/alice`);
    expect(urls.some((u) => u.startsWith("/api/hosts/"))).toBe(false);
    // And direct query call maps 404 unsupported to null.
    expect(
      await queryClient.fetchQuery(userProfileQuery(prReadScope(localSameDisplay), "alice")),
    ).toBeNull();
  });

  it("asks the routed PR for no mention suggestions or hovercards once its session says its provider has no people", async () => {
    const asked = (): string[] =>
      vi
        .mocked(fetch)
        .mock.calls.map(([input]) => urlOf(input))
        .filter((url) => url.includes("/mentionable") || url.includes("/user/"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonRes({ users: [], login: "alice", name: null })),
    );
    resetUi({ pr: prA, routeSettled: true });
    const scoped = ({ children }: { children: ReactNode }): ReactNode => (
      <QueryClientProvider client={queryClient}>
        <ReadScopeProvider scope={prReadScope(prA)}>{children}</ReadScopeProvider>
      </QueryClientProvider>
    );
    const reads = (): void => {
      useMentionable("", true);
      useUserProfile("alice");
    };
    queryClient.setQueryData(
      sessionKey(prA),
      makeSession({ ref: prA, capabilities: capabilitiesWithout("people") }),
    );
    const refused = renderHook(reads, { wrapper: scoped });
    await new Promise((done) => setTimeout(done, 50));
    expect(asked()).toEqual([]);
    refused.unmount();
    queryClient.clear();
    queryClient.setQueryData(sessionKey(prA), makeSession({ ref: prA }));
    renderHook(reads, { wrapper: scoped });
    await waitFor(() => expect(asked()).toHaveLength(2));
  });
});
