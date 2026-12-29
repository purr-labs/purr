import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Component, createElement, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import type { Rollup } from "vite";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prApiPath, type AuthPayload, type PrActingPayload } from "@purr/api-types";

import { ApiError, DiscardedResponseError, post } from "./api.ts";
import { resetAccountRevisionForTests, seedAuth, launchAnswer } from "./test/hosts.ts";
import { IdentityChip } from "./components/IdentityChip.tsx";
import { IdentityWriteQuestion } from "./components/IdentityWriteQuestion.tsx";
import {
  getMultiIdentityLazy,
  IdentityUiBoundary,
  setMultiIdentityImporterForTests,
} from "./components/multiIdentityLazy.tsx";
import { PrBrowser } from "./components/PrBrowser.tsx";
import { OpenTabRevisionsProvider } from "./components/PrRevisionProvider.tsx";
import { SettingsIdentities } from "./components/SettingsIdentities.tsx";
import { OpenAsChoices, offersOpenAs, TabIdentityNotice } from "./components/TabIdentityNotice.tsx";
import { resetDismissStackForTests } from "./lib/dismissStack.ts";
import { actingKey, adoptActing, installPrScope } from "./queries/acting.ts";
import { prKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { setIdentityMenuOpenFor, settleIdentityAnswer, useUi } from "./store.ts";
import { launchKey, recentPrsKey } from "./queries.ts";
import { GITHUB_CAPABILITIES, makeAuth, resetUi, stubResizeObserver } from "./test/fixtures.tsx";
import { listsFetch, heldRecents } from "./test/lists.ts";

// A PR route is scoped only when its segment names a provider (holds a `:`), so this
// locator carries one; the client never reads what it names.
const testPr = {
  locator: "test:L7",
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number: 7,
  needsAccount: true,
};
const PR = prApiPath(testPr);

/** The remember scopes the server names for `octo/purr`. */
const scopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/purr", label: "octo/purr" },
  owner: { key: "octo", label: "octo" },
};

const webSrcDir = dirname(fileURLToPath(import.meta.url));

const walkNonTestSources = (dir: string): string[] => {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkNonTestSources(full));
    else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.includes(".test.")) out.push(full);
  }
  return out.toSorted();
};

configure({ asyncUtilTimeout: 5000 });

const seedActing = (payload: PrActingPayload): void => {
  queryClient.setQueryData(actingKey(testPr), {
    ...payload,
    previousRevision: null,
  });
};

const jsonResponse = (status: number, body: unknown, rev: string): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "x-purr-account": rev,
    },
  });

const buildIdentitySurface = (withShell = false) =>
  createElement(QueryClientProvider, {
    client: queryClient,
    children: [
      ...(withShell
        ? [createElement("div", { key: "shell", "data-testid": "app-shell" }, "App shell")]
        : []),
      createElement(IdentityChip, { key: "chip", pr: testPr }),
      createElement(TabIdentityNotice, { key: "notice", openAsShown: false }),
      createElement(OpenAsChoices, {
        key: "open-as",
        pr: testPr,
        offer: true,
        children: createElement("button", { type: "button" }, "Try again"),
      }),
      createElement(IdentityWriteQuestion, { key: "write-q" }),
    ],
  });

let uninstall: (() => void) | undefined;

beforeEach(() => {
  setMultiIdentityImporterForTests();
  resetUi({ pr: testPr, tabs: [testPr], identityMenuOpenFor: null, toast: null });
  resetDismissStackForTests();
  queryClient.clear();
  uninstall = installPrScope();
});

afterEach(() => {
  settleIdentityAnswer(false);
  setMultiIdentityImporterForTests();
  cleanup();
  uninstall?.();
  queryClient.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

/** A render bug inside the identity UI (not a failed chunk load). */
const Broken = (): ReactNode => {
  throw new Error("a bug in the identity UI");
};

describe("multi-identity UI lazy chunk isolation", () => {
  it("emits a multi-identity-*.js chunk with zero static imports from index-*.js or any other chunk", async () => {
    const staticMultiUiRe =
      /\b(?:import|export)\b[\s\S]*?\bfrom\s*["'][^"']*multiIdentityUi(?:\.tsx?)?["']|\bimport\s*["'][^"']*multiIdentityUi(?:\.tsx?)?["']/;
    for (const file of walkNonTestSources(resolve(webSrcDir))) {
      const src = readFileSync(file, "utf8");
      expect(src, `${file} must not statically import/re-export multiIdentityUi`).not.toMatch(
        staticMultiUiRe,
      );
    }

    const res = await build({
      configFile: "./web/vite.config.ts",
      logLevel: "silent",
      build: {
        write: false,
      },
    });
    const buildResult = Array.isArray(res) ? res[0] : res;
    if (!buildResult || !("output" in buildResult)) {
      throw new Error("Expected RollupOutput with output array");
    }

    const chunks = buildResult.output.filter(
      (item): item is Rollup.OutputChunk => item.type === "chunk",
    );
    const multiChunk = chunks.find((chunk) =>
      /^assets\/multi-identity-[^/]+\.js$/.test(chunk.fileName),
    );
    expect(multiChunk).toBeDefined();
    expect(
      Object.keys(multiChunk!.modules).some((m) =>
        m.endsWith("/src/components/multiIdentityUi.tsx"),
      ),
    ).toBe(true);

    const multiFileName = multiChunk!.fileName;
    const multiBaseName = multiFileName.replace(/^assets\//, "");
    const escapedBase = multiBaseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Matches static ESM import/export declarations (`import ... from "./multi-identity-..."`,
    // `import "./multi-identity-..."`, `export ... from "./multi-identity-..."`), never `import(...)`.
    const staticImportRe = new RegExp(`\\b(?:import|export)\\b[^;]*?["']\\.\\/${escapedBase}["']`);

    const indexChunk = chunks.find(
      (chunk) => chunk.isEntry && /^assets\/index-[^/]+\.js$/.test(chunk.fileName),
    );
    expect(indexChunk).toBeDefined();
    expect(indexChunk!.imports).not.toContain(multiFileName);
    expect(indexChunk!.code).not.toMatch(staticImportRe);

    for (const chunk of chunks) {
      if (chunk.fileName === multiFileName) continue;
      expect(
        Object.keys(chunk.modules).some((m) => m.endsWith("/src/components/multiIdentityUi.tsx")),
        `${chunk.fileName} must not inline multiIdentityUi.tsx`,
      ).toBe(false);
      expect(
        chunk.imports,
        `${chunk.fileName} must not statically import ${multiFileName}`,
      ).not.toContain(multiFileName);
      expect(
        chunk.code,
        `${chunk.fileName} must have no static import statement for ${multiBaseName}`,
      ).not.toMatch(staticImportRe);
    }

    // Identity-only editors (Settings' label/colour editor) ship in the lazy chunk too: their
    // markers are in it and in no other chunk, the entry included.
    for (const marker of ["data-identity-swatch", "Identity label", "Identity color"]) {
      expect(multiChunk!.code.includes(marker), `${multiFileName} must carry ${marker}`).toBe(true);
      for (const chunk of chunks) {
        if (chunk.fileName === multiFileName) continue;
        expect(chunk.code.includes(marker), `${chunk.fileName} must not carry ${marker}`).toBe(
          false,
        );
      }
    }

    const dynamicImporters = chunks.filter((chunk) => chunk.dynamicImports.includes(multiFileName));
    expect(dynamicImporters.length).toBeGreaterThan(0);

    const indexHtml = buildResult.output.find(
      (item): item is Rollup.OutputAsset => item.type === "asset" && item.fileName === "index.html",
    );
    expect(indexHtml).toBeDefined();
    if (indexHtml && typeof indexHtml.source === "string") {
      expect(indexHtml.source).not.toContain(multiBaseName);
    }
    // A whole production build: seconds on a CI runner, past the 5 s default.
  }, 60_000);

  it("never fetches or mounts multiIdentityUi.tsx under a single-identity acting answer", async () => {
    const importer = vi.fn(() => import("./components/multiIdentityUi.tsx"));
    setMultiIdentityImporterForTests(importer);

    const singleIdentity: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [],
      scopes,
    };

    queryClient.setQueryData(actingKey(testPr), adoptActing(testPr, singleIdentity));
    expect(importer).toHaveBeenCalledTimes(0);

    const { container, rerender } = render(buildIdentitySurface());
    await act(async () => {
      await Promise.resolve();
    });

    expect(importer).toHaveBeenCalledTimes(0);
    expect(container.querySelector("[data-identity-chip]")).toBeNull();
    expect(container.querySelector("[data-identity-sep]")).toBeNull();
    expect(document.querySelector("[data-identity-menu]")).toBeNull();
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("[data-open-as]")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Open as/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    queryClient.setQueryData(
      actingKey(testPr),
      adoptActing(testPr, {
        ...singleIdentity,
        notice: { reason: "default", from: null },
        remembered: { scope: "repo", identityKey: "u-octo", login: "octocat" },
      }),
    );
    rerender(buildIdentitySurface());
    act(() => setIdentityMenuOpenFor(prKey(testPr)));
    await act(async () => {
      await Promise.resolve();
    });

    expect(importer).toHaveBeenCalledTimes(0);
    expect(container.querySelector("[data-identity-chip]")).toBeNull();
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(container.querySelector("[data-open-as]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("with one identity none of the reach UI or multi-identity chunk loads", async () => {
    const importer = vi.fn(() => import("./components/multiIdentityUi.tsx"));
    setMultiIdentityImporterForTests(importer);

    seedAuth({
      revision: "rev-octo",
      capabilities: GITHUB_CAPABILITIES,
      state: "signed-in",
      reason: null,
      source: "gh",
      host: "github.com",
      webOrigin: "https://github.com",
      login: "octocat",
      credentialStorage: null,
      device: null,
      appAvailable: true,
      identities: [
        {
          identityKey: "u-octo",
          login: "octocat",
          source: "gh",
          status: "active",
          confirmed: true,
        },
      ],
      confirmed: true,
    } satisfies AuthPayload);
    // One identity: the server omits `needsAuthorising` from both answers.
    queryClient.setQueryData(
      actingKey(testPr),
      adoptActing(testPr, {
        identityKey: "u-octo",
        login: "octocat",
        revision: "rev-octo",
        notice: null,
        choices: [],
        scopes,
      }),
    );

    render(
      createElement(QueryClientProvider, {
        client: queryClient,
        children: [
          createElement(SettingsIdentities, { key: "settings" }),
          // The SAML error view (sso-required) under the same answer.
          createElement(OpenAsChoices, {
            key: "open-as",
            pr: testPr,
            offer: true,
            ssoRequired: true,
            children: createElement("button", { type: "button" }, "Try again"),
          }),
          createElement(TabIdentityNotice, { key: "notice", openAsShown: false }),
        ],
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(importer).toHaveBeenCalledTimes(0);
    expect(screen.getByText("@octocat")).toBeTruthy();
    expect(document.querySelector("[data-identity-reach]")).toBeNull();
    expect(screen.queryByText("Needs authorization")).toBeNull();
    expect(document.querySelector("[data-identity-authorise]")).toBeNull();
    expect(document.querySelector("[data-identity-check-again]")).toBeNull();
    expect(document.querySelector("[data-open-as]")).toBeNull();
    expect(document.querySelector("[data-open-as-needs-authorising]")).toBeNull();
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("IdentityTag, BrowseIdentityFilter and IdentityCustomizeForm are only in the multi-identity chunk; with one identity the importer is not called on the landing", async () => {
    // Defined in the lazy module alone: no other source declares them.
    for (const file of walkNonTestSources(resolve(webSrcDir))) {
      if (file.endsWith("multiIdentityUi.tsx")) continue;
      expect(readFileSync(file, "utf8"), file).not.toMatch(
        /\b(?:const|function)\s+(?:IdentityTag|BrowseIdentityFilter|IdentityCustomizeForm)\b/,
      );
    }
    const importer = vi.fn(() => import("./components/multiIdentityUi.tsx"));
    setMultiIdentityImporterForTests(importer);
    stubResizeObserver();
    const browseRow = {
      locator: "test:L1",
      repoPath: "octo/purr",
      repoName: "purr",
      repoOwner: "octo",
      number: 1,
      source: "search",
      title: "Solo row",
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-08-30T00:00:00Z",
      isDraft: false,
      headRefName: "fix-bug",
      reviewDecision: null,
      checks: null,
      mergeable: "UNKNOWN",
      state: "OPEN",
      closedAt: null,
      mergedAt: null,
      baseRefName: "main",
      commentsCount: 0,
      labels: [],
      reviewRequests: [],
      latestReviews: [],
      lastCommitAt: null,
    };
    let sources: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        listsFetch((path: string) =>
          Promise.resolve(
            new Response(
              path.startsWith("/api/lists/browse")
                ? JSON.stringify({
                    rows: [browseRow],
                    total: 1,
                    viewer: "octo",
                    remote: { status: "ok" },
                    ...(sources === undefined ? {} : { sources }),
                  })
                : "{}",
            ),
          ),
        ),
      ),
    );
    seedAuth(makeAuth());
    queryClient.setQueryData(launchKey, launchAnswer());
    queryClient.setQueryData(recentPrsKey(), heldRecents());
    const { unmount } = render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(OpenTabRevisionsProvider, null, createElement(PrBrowser)),
      ),
    );
    await screen.findByText("Solo row");
    await act(async () => {
      await Promise.resolve();
    });
    expect(importer).toHaveBeenCalledTimes(0);
    expect(document.querySelector("[data-identity-filter]")).toBeNull();
    unmount();

    // A merged answer mounts them from the chunk.
    sources = [
      { identityKey: "u-octo", status: "ok" },
      { identityKey: "u-hubot", status: "ok" },
    ];
    queryClient.clear();
    queryClient.setQueryData(launchKey, launchAnswer());
    queryClient.setQueryData(recentPrsKey(), heldRecents());
    render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(OpenTabRevisionsProvider, null, createElement(PrBrowser)),
      ),
    );
    await screen.findByText("Solo row");
    await waitFor(() => expect(document.querySelector("[data-identity-filter]")).not.toBeNull());
    expect(importer).toHaveBeenCalled();
  });

  it("with one identity, a session error view mounts nothing from the chunk", async () => {
    const importer = vi.fn(() => import("./components/multiIdentityUi.tsx"));
    setMultiIdentityImporterForTests(importer);

    // One identity: no choices and never `keychainRefused` (no pinned context exists).
    queryClient.setQueryData(
      actingKey(testPr),
      adoptActing(testPr, {
        identityKey: "u-octo",
        login: "octocat",
        revision: "rev-octo",
        notice: null,
        choices: [],
        scopes,
      }),
    );

    for (const [status, code] of [
      [409, "identity-signed-out"],
      [401, "signed-out"],
      [404, "not-found-or-inaccessible"],
      [403, "sso-required"],
    ] as const) {
      const error = new ApiError("refused", status, code);
      const view = render(
        createElement(QueryClientProvider, {
          client: queryClient,
          children: [
            createElement(TabIdentityNotice, { key: "notice", openAsShown: offersOpenAs(error) }),
            createElement(OpenAsChoices, {
              key: "open-as",
              pr: testPr,
              offer: offersOpenAs(error),
              children: createElement("button", { type: "button" }, "Try again"),
            }),
          ],
        }),
      );
      await act(async () => {
        await Promise.resolve();
      });

      expect(importer).toHaveBeenCalledTimes(0);
      expect(document.querySelector("[data-open-as]")).toBeNull();
      expect(document.querySelector("[data-open-as-keychain-refused]")).toBeNull();
      expect(document.querySelector("[data-tab-identity-keychain]")).toBeNull();
      expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      view.unmount();
    }
  });

  it("prefetches multiIdentityUi.tsx once as soon as an acting answer first carries choices", async () => {
    const importer = vi.fn(() => import("./components/multiIdentityUi.tsx"));
    setMultiIdentityImporterForTests(importer);

    const twoIdentities: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
      scopes,
    };

    // Before any component renders, adopting an answer with choices starts the import once.
    queryClient.setQueryData(actingKey(testPr), adoptActing(testPr, twoIdentities));
    expect(importer).toHaveBeenCalledTimes(1);

    // Subsequent acting answers and component mounts reuse that single import.
    const otherRef = { ...testPr, locator: "test:L99", number: 99 };
    queryClient.setQueryData(actingKey(otherRef), adoptActing(otherRef, twoIdentities));
    expect(importer).toHaveBeenCalledTimes(1);

    render(buildIdentitySurface());
    expect(await screen.findByRole("button", { name: "This tab acts as @octocat" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Open as @hubot" })).toBeTruthy();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it("keeps OpenAsChoices fallback children mounted with zero flicker while multiIdentityUi loads", async () => {
    let releaseChunk!: () => void;
    const gate = new Promise<void>((done) => {
      releaseChunk = done;
    });
    const importer = vi.fn(() => gate.then(() => import("./components/multiIdentityUi.tsx")));
    setMultiIdentityImporterForTests(importer);

    seedActing({
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
      scopes,
    });

    render(
      createElement(QueryClientProvider, {
        client: queryClient,
        children: createElement(OpenAsChoices, {
          pr: testPr,
          offer: true,
          children: createElement("button", { type: "button" }, "Try again"),
        }),
      }),
    );

    expect(importer).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Open as @hubot" })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    await act(async () => {
      releaseChunk();
    });

    expect(await screen.findByRole("button", { name: "Open as @hubot" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("fails safe on a rejected chunk import (fallback, toast, app stays mounted, held write discarded) and retries on a later mount", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    let shouldFail = true;
    const importer = vi.fn(() =>
      shouldFail
        ? Promise.reject(new Error("Failed to fetch dynamically imported module"))
        : import("./components/multiIdentityUi.tsx"),
    );
    setMultiIdentityImporterForTests(importer);

    const unanswered: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: { reason: "default", from: null },
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
      scopes,
    };
    const writeCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        writeCalls.push(url);
        return Promise.resolve(
          jsonResponse(409, { error: "unanswered", code: "identity-unanswered" }, "rev-octo"),
        );
      }),
    );

    seedActing(unanswered);
    const { unmount } = render(buildIdentitySurface(true));

    const write = post(`${PR}/review/comments`, { body: "hi" });
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);

    // App stays mounted, OpenAsChoices renders fallback child, toast notifies, write never retried.
    expect(screen.getByTestId("app-shell").textContent).toBe("App shell");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Open as/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "This tab acts as @octocat" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useUi.getState().pendingIdentityQuestion).toBeNull();
    expect(useUi.getState().toast?.message).toBe("Couldn't load identity controls");
    expect(writeCalls).toEqual([`${PR}/review/comments`]);

    // Later mount retries the import instead of re-throwing a cached React.lazy rejection.
    const callsAfterFailure = importer.mock.calls.length;
    unmount();
    shouldFail = false;

    render(buildIdentitySurface(true));
    expect(await screen.findByRole("button", { name: "This tab acts as @octocat" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Open as @hubot" })).toBeTruthy();
    expect(importer.mock.calls.length).toBeGreaterThan(callsAfterFailure);

    const retriedWrite = post(`${PR}/review/comments`, { body: "retry" });
    retriedWrite.catch(() => {});
    const sheet = await screen.findByRole("dialog");
    expect(sheet.textContent).toContain("Post as @octocat?");
  });
  it("lets a render error that is not a failed load propagate past the boundary (no toast, no rotation)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    class Outer extends Component<{ children: ReactNode }, { caught: string | null }> {
      override state = { caught: null as string | null };
      static getDerivedStateFromError(error: unknown) {
        return { caught: error instanceof Error ? error.message : String(error) };
      }
      override render(): ReactNode {
        return this.state.caught === null
          ? this.props.children
          : createElement("p", { "data-testid": "outer" }, this.state.caught);
      }
    }
    const lazyBefore = getMultiIdentityLazy();
    render(
      createElement(
        Outer,
        null,
        createElement(IdentityUiBoundary, {
          lazyId: lazyBefore.id,
          fallback: createElement("span", null, "fallback"),
          children: createElement(Broken),
        }),
      ),
    );
    expect(screen.getByTestId("outer").textContent).toBe("a bug in the identity UI");
    expect(screen.queryByText("fallback")).toBeNull();
    expect(useUi.getState().toast).toBeNull();
    expect(getMultiIdentityLazy()).toBe(lazyBefore);
  });
});
