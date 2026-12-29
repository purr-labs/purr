// The artifact hooks read only while their surface shows, and only for the routed PR.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { QueryObserver } from "@tanstack/react-query";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeArtifactVersion,
  makeFile,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ARTIFACT_VERSION_GONE_CODE } from "@purr/api-types";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { queryClient } from "../queryClient.ts";
import {
  closePanelById,
  openBlobPanel,
  openSplitPanel,
  setActivePanelPath,
  useUi,
} from "../store.ts";
import { setActiveLocation } from "../lib/panels.ts";
import { useDiff } from "./diff.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import {
  artifactsKey,
  artifactsNewestKey,
  diffKey,
  diffPrefix,
  resolvePrKey,
  sessionKey,
} from "./keys.ts";
import { invalidateArtifactLists } from "./artifactLists.ts";
import { DiffPane } from "../components/DiffPane.tsx";
import { ARTIFACT_FINGERPRINT_FIXTURE as FP } from "../test/fixtures.tsx";
import { useArtifactContent, useArtifacts, useArtifactsNewest } from "./artifacts.ts";
import { useSnapshotId } from "./session.ts";

const Probe = ({ enabled }: { enabled: boolean }) => {
  const list = useArtifacts("head", enabled);
  const newest = useArtifactsNewest();
  return (
    <p>
      {list.data?.artifacts.length ?? "-"}/{newest.data?.artifacts.length ?? "-"}
    </p>
  );
};

afterEach(() => vi.unstubAllGlobals());

describe("artifact hooks", () => {
  it("reads seeded answers for the routed PR", async () => {
    resetUi({ pr: fixtureRef });
    const fetchSpy = vi.fn(() => Promise.reject(new Error("no network")));
    vi.stubGlobal("fetch", fetchSpy);
    const view = renderWithData(<Probe enabled />, {
      artifacts: {
        newest: makeArtifactsPayload([makeArtifact()]),
        byScope: { head: makeArtifactsPayload([makeArtifact(), makeArtifact({ key: "b" })]) },
      },
    });
    await waitFor(() => expect(view.container.textContent).toBe("2/1"));
  });

  it("the scoped list is not read while its tab is hidden", async () => {
    resetUi({ pr: fixtureRef });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return Promise.reject(new Error("no network"));
      }),
    );
    renderWithData(<Probe enabled={false} />, {
      artifacts: { newest: makeArtifactsPayload([makeArtifact()]) },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(urls.filter((u) => u.includes("/artifacts?scope="))).toEqual([]);
  });
});

const acting = {
  identityKey: "u",
  login: "u",
  revision: "r",
  notice: null,
  choices: [],
  scopes: { repo: { key: "o/r", label: "o/r" }, owner: { key: "o", label: "o" } },
};

const ContentProbe = () => {
  const content = useArtifactContent("head", "k1", FP);
  const data = content.data;
  return <p>{data?.format === "html" ? (data.previewToken ?? "none") : "-"}</p>;
};

describe("artifact content under a moving binding", () => {
  let uninstall: () => void;
  let incarnation = "i1";
  let contentRequests = 0;
  let status = 200;

  beforeEach(() => {
    uninstall = installPrScope();
    resetUi({ pr: fixtureRef, routeSettled: true });
    queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), {
      ref: { ...fixtureRef, needsAccount: true },
    });
    incarnation = "i1";
    contentRequests = 0;
    status = 200;
    queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, "i1"));
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = typeof input === "string" ? input : input instanceof URL ? input.href : "";
        let body: unknown = acting;
        let code = 200;
        if (path.includes("/content")) {
          contentRequests++;
          code = status;
          body =
            status === 200
              ? {
                  key: "k1",
                  fingerprint: FP,
                  version: 1,
                  tooLarge: false,
                  format: "html",
                  source: null,
                  previewToken: `token-${incarnation}-${contentRequests}`,
                }
              : { code: ARTIFACT_VERSION_GONE_CODE, error: "gone" };
        }
        const text = JSON.stringify(body);
        const response = new Response(text, {
          status: code,
          headers: {
            "content-type": "application/json",
            "x-purr-account": "r",
            "x-purr-incarnation": incarnation,
          },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }),
    );
  });
  afterEach(() => {
    uninstall();
    queryClient.clear();
    resetAccountRevisionForTests();
  });

  it("re-reads content, and takes its new preview token, when the binding moves under the same revision", async () => {
    const view = renderWithData(<ContentProbe />, { client: queryClient });
    await waitFor(() => expect(view.container.textContent).toMatch(/^token-i1-/));
    incarnation = "i2";
    queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, "i2"));
    await waitFor(() => expect(view.container.textContent).toMatch(/^token-i2-/));
  });

  it("does not read a version gone again, nor loop, when the lists are marked stale", async () => {
    status = 409;
    queryClient.setQueryData(artifactsNewestKey(fixtureRef), makeArtifactsPayload([]));
    queryClient.setQueryData(artifactsKey(fixtureRef, "head"), makeArtifactsPayload([]));
    renderWithData(<ContentProbe />, { client: queryClient });
    await waitFor(() =>
      expect(queryClient.getQueryState(artifactsNewestKey(fixtureRef))?.isInvalidated).toBe(true),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(contentRequests).toBe(1);
  });
});

const NewestProbe = () => {
  const newest = useArtifactsNewest();
  return <p>{newest.data?.artifacts.length ?? "-"}</p>;
};

/** Discovery waits for the shown file's diff (spec §7: after the diff's first paint). */
describe("discovery after the diff", () => {
  let uninstall: () => void;
  let newestRequests = 0;
  let discoveryDiffRequests = 0;
  const DIFF_PATH = "src/widget.ts";

  let unobserve = () => {};
  /** The shown file's diff, observed (as the diff pane does) and in flight until `settle`. */
  const diffInFlight = () => {
    let settle!: (ok: boolean) => void;
    const answer = new Promise<unknown>((resolve, reject) => {
      settle = (ok) => (ok ? resolve({ hunks: [] }) : reject(new Error("diff failed")));
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, "s1", "head", DIFF_PATH, 3, false),
      queryFn: () => answer,
      retry: false,
    });
    unobserve = observer.subscribe(() => {});
    return settle;
  };

  beforeEach(() => {
    uninstall = installPrScope();
    resetUi({ pr: fixtureRef, routeSettled: true, booted: true, path: DIFF_PATH });
    queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), {
      ref: { ...fixtureRef, needsAccount: true },
    });
    queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, "i1"));
    newestRequests = 0;
    discoveryDiffRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = typeof input === "string" ? input : input instanceof URL ? input.href : "";
        let body: unknown = acting;
        if (path.includes("/diff?")) discoveryDiffRequests++;
        if (path.includes("/artifacts/newest")) {
          newestRequests++;
          body = makeArtifactsPayload([makeArtifact()]);
        }
        const text = JSON.stringify(body);
        const response = new Response(text, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-purr-account": "r",
            "x-purr-incarnation": "i1",
          },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }),
    );
  });
  afterEach(() => {
    unobserve();
    unobserve = () => {};
    uninstall();
    queryClient.clear();
    resetAccountRevisionForTests();
  });

  it("does not read the newest list before the diff has data, and reads it once after", async () => {
    const settle = diffInFlight();
    const view = renderWithData(<NewestProbe />, {
      client: queryClient,
      session: makeSession({ snapshotId: "s1" }),
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(newestRequests).toBe(0);
    settle(true);
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    await new Promise((r) => setTimeout(r, 50));
    expect(newestRequests).toBe(1);
  });

  it("reads the newest list once the diff settles with an error", async () => {
    const settle = diffInFlight();
    const view = renderWithData(<NewestProbe />, {
      client: queryClient,
      session: makeSession({ snapshotId: "s1" }),
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(newestRequests).toBe(0);
    settle(false);
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
  });

  it("stays open once the diff has answered: a later file's pending diff doesn't stop a refresh", async () => {
    diffInFlight()(true);
    const view = renderWithData(<NewestProbe />, {
      client: queryClient,
      session: makeSession({ snapshotId: "s1" }),
    });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    setActivePanelPath("src/other.ts");
    const observer = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, "s1", "head", "src/other.ts", 3, false),
      queryFn: () => new Promise<never>(() => {}),
    });
    const stop = observer.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 50)); // the new file has rendered
    await queryClient.invalidateQueries({ queryKey: artifactsNewestKey(fixtureRef) });
    await waitFor(() => expect(newestRequests).toBe(2));
    stop();
  });

  it("another file's pending diff (a folder section's) doesn't hold it once the shown file's answers", async () => {
    const observer = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, "s1", "head", "src/other.ts", 3, false),
      queryFn: () => new Promise<never>(() => {}),
    });
    onTestFinished(observer.subscribe(() => {}));
    diffInFlight()(true);
    const view = renderWithData(<NewestProbe />, {
      client: queryClient,
      session: makeSession({ snapshotId: "s1" }),
    });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
  });

  it("reads the newest list when the view fetches no diff at all", async () => {
    setActivePanelPath(null);
    const view = renderWithData(<NewestProbe />, {
      client: queryClient,
      session: makeSession({ snapshotId: "s1" }),
    });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
    expect(discoveryDiffRequests).toBe(0);
  });
});

const FP_C2 = "C2C2C2C2C2C2C2C2C2C2C2";

/** The scope list and the reader's content for the routed scope (the tab open on a step). */
const ScopeProbe = () => {
  const scope = useUi((state) => state.scope);
  const list = useArtifacts(scope, true);
  const content = useArtifactContent(scope, "art1", scope === "head" ? FP : FP_C2);
  return (
    <p>
      {list.data?.commit ?? "-"}/{content.data?.fingerprint ?? "-"}
    </p>
  );
};

const FP_S2 = "S2S2S2S2S2S2S2S2S2S2S2";

/** The reader's content on head, for the version the session's snapshot lists. */
const SnapshotContentProbe = () => {
  const snapshot = useSnapshotId(fixtureRef, { enabled: false });
  const content = useArtifactContent("head", "art1", snapshot === "s2" ? FP_S2 : FP);
  return <p>{content.data?.fingerprint ?? "-"}</p>;
};

/** A step's scope list and content wait for that scope's diff (spec §7). */
describe("scope reads after the scope's diff", () => {
  let uninstall: () => void;
  const DIFF_PATH = "src/widget.ts";
  const C2 = "c2c2c2c".padEnd(40, "0");
  const requests: string[] = [];
  const stops: (() => void)[] = [];

  /** `scope`'s diff of the shown file, observed (as the diff pane does) and in flight. */
  const diffInFlight = (scope: string, snapshotId = "s1", context = 3, hideWhitespace = false) => {
    let settle!: (ok: boolean) => void;
    const answer = new Promise<unknown>((resolve, reject) => {
      settle = (ok) => (ok ? resolve({ hunks: [] }) : reject(new Error("diff failed")));
    });
    const observer = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, snapshotId, scope, DIFF_PATH, context, hideWhitespace),
      queryFn: () => answer,
      retry: false,
    });
    stops.push(observer.subscribe(() => {}));
    return settle;
  };
  /** The session the diffs above were read under. */
  const atS1 = makeSession({ snapshotId: "s1" });
  const forScope = (scope: string) =>
    requests.filter((url) => url.includes(`scope=${scope}`) && !url.includes("/newest"));

  beforeEach(() => {
    uninstall = installPrScope();
    resetUi({ pr: fixtureRef, routeSettled: true, booted: true, path: DIFF_PATH, scope: "head" });
    queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), {
      ref: { ...fixtureRef, needsAccount: true },
    });
    queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, "i1"));
    requests.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : "";
        let body: unknown = acting;
        if (url.includes("/artifacts")) {
          requests.push(url);
          const scope = new URL(url, "http://x").searchParams.get("scope") ?? "head";
          const fingerprint = new URL(url, "http://x").searchParams.get("fingerprint");
          body =
            fingerprint !== null
              ? {
                  key: "art1",
                  fingerprint,
                  version: 1,
                  tooLarge: false,
                  format: "markdown",
                  body: "x",
                }
              : makeArtifactsPayload([makeArtifact()], { commit: scope });
        }
        const text = JSON.stringify(body);
        const response = new Response(text, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-purr-account": "r",
            "x-purr-incarnation": "i1",
          },
        });
        response.json = () => Promise.resolve(JSON.parse(text));
        return Promise.resolve(response);
      }),
    );
  });
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    uninstall();
    queryClient.clear();
    resetAccountRevisionForTests();
  });

  /** On the head scope with its reads done, then a step to C2 whose diff is in flight. */
  const stepWithDiffInFlight = async () => {
    diffInFlight("head")(true);
    const view = renderWithData(<ScopeProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(`head/${FP}`));
    const settle = diffInFlight(C2);
    useUi.setState({ scope: C2 });
    await new Promise((r) => setTimeout(r, 100));
    return { view, settle };
  };

  it("no list or content read for a step's scope while its diff is pending; one of each after", async () => {
    const { view, settle } = await stepWithDiffInFlight();
    expect(forScope(C2)).toEqual([]);
    settle(true);
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
    await new Promise((r) => setTimeout(r, 50));
    expect(forScope(C2).filter((url) => url.includes("/content"))).toHaveLength(1);
    expect(forScope(C2).filter((url) => !url.includes("/content"))).toHaveLength(1);
  });

  it("after a Refresh, a new version's content waits for the new snapshot's diff, not the old one's", async () => {
    // The reader on head, its snapshot's diff answered; a Refresh then adopts snapshot s2, whose
    // refreshed list names a new version of the open artifact (the probe picks it by snapshot).
    diffInFlight("head")(true);
    const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    const settle = diffInFlight("head", "s2");
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    await new Promise((r) => setTimeout(r, 100));
    const newVersion = () => requests.filter((url) => url.includes(`fingerprint=${FP_S2}`));
    expect(newVersion()).toEqual([]);
    settle(true);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
    expect(newVersion()).toHaveLength(1);
  });

  // The diff the pane shows is the one for the tab's context and whitespace mode: another
  // mode's settled diff of the same file (cached from an earlier visit) doesn't answer for it.
  // "context override": the session's one-off context (`contextOverride`, as `cycleContext` sets
  // it) is what the pane reads, over the persisted `context`.
  for (const change of ["context", "context override", "whitespace"] as const) {
    it(`content waits for the shown ${change} mode's pending diff, not another mode's settled one`, async () => {
      // Visited with 3 lines of context, whitespace shown: that diff is cached.
      queryClient.setQueryData(diffKey(fixtureRef, "s1", "head", DIFF_PATH, 3, false), {
        hunks: [],
      });
      // Back with 12 lines (or whitespace hidden): its diff is in flight.
      const settle =
        change === "whitespace"
          ? diffInFlight("head", "s1", 3, true)
          : diffInFlight("head", "s1", 12, false);
      act(() =>
        useUi.setState(
          change === "context"
            ? { context: 12 }
            : change === "context override"
              ? { context: 3, contextOverride: 12 }
              : { hideWhitespace: true },
        ),
      );
      const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
      await new Promise((r) => setTimeout(r, 100));
      const read = () => requests.filter((url) => url.includes(`fingerprint=${FP}`));
      expect(read()).toEqual([]);
      settle(true);
      await waitFor(() => expect(view.container.textContent).toBe(FP));
      expect(read()).toHaveLength(1);
    });
  }

  it("content is read when no path is shown, and no diff is asked for", async () => {
    setActivePanelPath(null);
    const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => typeof url === "string" && url.includes("/diff?")),
    ).toEqual([]);
  });

  it("with no pane reading the shown file's diff, the gate asks for it and opens when it answers", async () => {
    const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => typeof url === "string" && url.includes("/diff?")),
    ).toHaveLength(1);
  });

  it("content is read once a session that was unknown becomes known", async () => {
    // While the session is unknown nothing is read at all (the artifacts capability is the
    // session's); the gate must then open for the session's snapshot, not stay closed.
    let show = () => {};
    const Later = () => {
      const [shown, setShown] = useState(false);
      show = () => setShown(true);
      return shown ? <SnapshotContentProbe /> : null;
    };
    const view = renderWithData(<Later />, { client: queryClient, session: atS1 });
    await queryClient.resetQueries({ queryKey: sessionKey(fixtureRef) });
    expect(queryClient.getQueryData(sessionKey(fixtureRef))).toBeUndefined();
    act(() => show());
    await new Promise((r) => setTimeout(r, 50));
    queryClient.setQueryData(sessionKey(fixtureRef), atS1);
    await waitFor(() => expect(view.container.textContent).toBe(FP));
  });

  it("a step's diff that errors still lets its list and content be read", async () => {
    const { view, settle } = await stepWithDiffInFlight();
    expect(forScope(C2)).toEqual([]);
    settle(false);
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
    expect(forScope(C2)).toHaveLength(2);
  });
});

/**
 * The gate waits on the diffs the panes themselves read (spec 2026-12-20, the diff gate as a
 * dependent query): every split panel's file, by the pane's own key, one request each.
 */
describe("the gate waits on the panes' own diffs", () => {
  let uninstall: () => void;
  const A = "src/widget.ts";
  const B = "src/other.ts";
  const C2 = "c2c2c2c".padEnd(40, "0");
  const requests: string[] = [];
  /** Diff requests in flight, by URL, each answered by the test. */
  const held = new Map<
    string,
    { settle: (ok: boolean, status?: number) => void; signal?: AbortSignal | null }[]
  >();
  let contentStatus = 200;
  const atS1 = makeSession({ snapshotId: "s1" });

  const respond = (body: unknown, status = 200) => {
    const text = JSON.stringify(body);
    const response = new Response(text, {
      status,
      headers: {
        "content-type": "application/json",
        "x-purr-account": "r",
        "x-purr-incarnation": "i1",
      },
    });
    response.json = () => Promise.resolve(JSON.parse(text));
    return response;
  };
  const diffParams = (url: string) => new URL(url, "http://x").searchParams;
  const diffRequests = (path?: string, scope?: string) =>
    requests.filter(
      (url) =>
        url.includes("/diff?") &&
        (path === undefined || diffParams(url).get("path") === path) &&
        (scope === undefined || (diffParams(url).get("commit") ?? "head") === scope),
    );
  const artifactReads = (scope: string) =>
    requests.filter((url) => url.includes("/artifacts") && url.includes(`scope=${scope}`));
  /** Answers every held diff request for `path` (and `scope`, and `context` when given). */
  const settleDiff = (
    path: string,
    scope = "head",
    ok = true,
    only: { context?: number; status?: number } = {},
  ) => {
    for (const [url, waiters] of held) {
      if (diffParams(url).get("path") !== path) continue;
      if ((diffParams(url).get("commit") ?? "head") !== scope) continue;
      if (only.context !== undefined && diffParams(url).get("context") !== String(only.context))
        continue;
      for (const waiter of waiters.splice(0)) waiter.settle(ok, only.status);
    }
  };
  /** Diff requests for `path` still waiting for their answer (not aborted). */
  const liveDiffs = (path: string) =>
    [...held.entries()]
      .filter(([url]) => diffParams(url).get("path") === path)
      .flatMap(([url, waiters]) =>
        waiters.filter((waiter) => !waiter.signal?.aborted).map(() => url),
      );
  /** The list's version of art1, and whether list reads are held for `answerLists`. */
  let listFingerprint = FP;
  let holdLists = false;
  const heldLists: (() => void)[] = [];
  const answerLists = () => {
    for (const answer of heldLists.splice(0)) answer();
  };

  beforeEach(() => {
    uninstall = installPrScope();
    resetUi({ pr: fixtureRef, routeSettled: true, booted: true, path: A, scope: "head" });
    queryClient.setQueryData(resolvePrKey("locator", fixtureRef.locator), {
      ref: { ...fixtureRef, needsAccount: true },
    });
    queryClient.setQueryData(actingKey(fixtureRef), adoptActing(fixtureRef, acting, "i1"));
    requests.length = 0;
    held.clear();
    contentStatus = 200;
    listFingerprint = FP;
    holdLists = false;
    heldLists.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : "";
        requests.push(url);
        if (url.includes("/diff?")) {
          return new Promise<Response>((resolve) => {
            const waiters = held.get(url) ?? [];
            waiters.push({
              signal: init?.signal,
              settle: (ok, status = 422) =>
                resolve(
                  ok
                    ? respond({ files: [], revs: { left: "l", right: "r" } })
                    : respond({ error: "diff failed" }, status),
                ),
            });
            held.set(url, waiters);
          });
        }
        if (url.includes("/artifacts")) {
          const params = new URL(url, "http://x").searchParams;
          const scope = params.get("scope") ?? "head";
          const fingerprint = params.get("fingerprint");
          if (fingerprint !== null) {
            return Promise.resolve(
              contentStatus === 200
                ? respond({
                    key: "art1",
                    fingerprint,
                    version: 1,
                    tooLarge: false,
                    format: "markdown",
                    body: "x",
                  })
                : respond({ code: ARTIFACT_VERSION_GONE_CODE, error: "gone" }, contentStatus),
            );
          }
          // The version as of the request, so a held answer is the one it was asked for.
          const asked = listFingerprint;
          const list = () =>
            respond(
              makeArtifactsPayload(
                [makeArtifact({ selected: makeArtifactVersion({ fingerprint: asked }) })],
                { commit: scope },
              ),
            );
          if (holdLists)
            return new Promise<Response>((resolve) => heldLists.push(() => resolve(list())));
          return Promise.resolve(list());
        }
        if (url.includes("/acting") || url.includes("/account"))
          return Promise.resolve(respond(acting));
        // Anything else the real diff pane asks (review, moves, notes): not found.
        return Promise.resolve(new Response("{}", { status: 404 }));
      }),
    );
  });
  afterEach(() => {
    for (const waiters of held.values()) for (const waiter of waiters) waiter.settle(true);
    answerLists();
    uninstall();
    queryClient.clear();
    resetAccountRevisionForTests();
  });

  const ListAndContent = () => {
    const scope = useUi((state) => state.scope);
    const list = useArtifacts(scope, true);
    const content = useArtifactContent(scope, "art1", scope === "head" ? FP : FP_C2);
    return (
      <p>
        {list.data?.commit ?? "-"}/{content.data?.fingerprint ?? "-"}
      </p>
    );
  };
  const ContentOnly = () => {
    const content = useArtifactContent("head", "art1", FP);
    return <p>{content.data?.fingerprint ?? (content.isError ? "error" : "-")}</p>;
  };
  /** On head with both reads done (head's diffs answered), then a step to C2. */
  const onHeadThenStep = async () => {
    const view = renderWithData(<ListAndContent />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(diffRequests(A, "head").length).toBeGreaterThan(0));
    settleDiff(A);
    settleDiff(B);
    await waitFor(() => expect(view.container.textContent).toBe(`head/${FP}`));
    act(() => useUi.setState({ scope: C2 }));
    await new Promise((r) => setTimeout(r, 100));
    return view;
  };

  it("a step's list and content wait for every split panel's diff, not only the active one's", async () => {
    act(() => {
      openSplitPanel(B);
    });
    const view = await onHeadThenStep();
    expect(diffRequests(A, C2)).toHaveLength(1);
    expect(diffRequests(B, C2)).toHaveLength(1);
    settleDiff(useUi.getState().path ?? A, C2);
    await new Promise((r) => setTimeout(r, 100));
    expect(artifactReads(C2)).toEqual([]);
    settleDiff(useUi.getState().path === A ? B : A, C2);
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
  });

  it("two panels on the same file read it once, and closing one keeps the gate waiting", async () => {
    // One observer per key: TanStack warns when one `useQueries` holds a key twice.
    const warn = vi.spyOn(console, "warn");
    onTestFinished(() => warn.mockRestore());
    act(() => {
      openSplitPanel(A);
    });
    expect(useUi.getState().panels.panels.filter((panel) => panel.path === A)).toHaveLength(2);
    const view = await onHeadThenStep();
    expect(diffRequests(A, C2)).toHaveLength(1);
    expect(warn.mock.calls.filter(([message]) => String(message).includes("Duplicate"))).toEqual(
      [],
    );
    act(() => closePanelById(useUi.getState().panels.active));
    await new Promise((r) => setTimeout(r, 100));
    expect(artifactReads(C2)).toEqual([]);
    settleDiff(A, C2);
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
  });

  it("closing the panel whose diff is pending opens the gate", async () => {
    const other = act(() => openSplitPanel(B));
    void other;
    const view = await onHeadThenStep();
    settleDiff(A, C2);
    await new Promise((r) => setTimeout(r, 100));
    expect(artifactReads(C2)).toEqual([]);
    const pendingPanel = useUi.getState().panels.panels.find((panel) => panel.path === B)!;
    act(() => closePanelById(pendingPanel.id));
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
  });

  it("a cold list read waits for a diff that replaces a pending one (a context switch)", async () => {
    const view = await onHeadThenStep();
    expect(artifactReads(C2)).toEqual([]);
    act(() => useUi.setState({ context: 12 }));
    await new Promise((r) => setTimeout(r, 100));
    const contexts = diffRequests(A, C2).map((url) => diffParams(url).get("context"));
    expect(contexts).toContain("3");
    expect(contexts).toContain("12");
    // The replaced request answering doesn't open it: the shown context's is still pending.
    settleDiff(A, C2, true, { context: 3 });
    await new Promise((r) => setTimeout(r, 100));
    expect(artifactReads(C2)).toEqual([]);
    settleDiff(A, C2, true, { context: 12 });
    await waitFor(() => expect(view.container.textContent).toBe(`${C2}/${FP_C2}`));
  });

  it("an active blob panel asks for no PR diff and doesn't hold the gate", async () => {
    act(() => {
      openBlobPanel("old/gone.ts", "abc1234");
    });
    const view = renderWithData(<ContentOnly />, { client: queryClient, session: atS1 });
    // The diff panel beside it still holds the gate until its diff answers.
    await waitFor(() => expect(diffRequests(A).length).toBeGreaterThan(0));
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(diffRequests("old/gone.ts")).toEqual([]);
  });

  it("folder view doesn't hold the gate, and a section's diff isn't asked for by it", async () => {
    act(() =>
      useUi.setState({ panels: setActiveLocation(useUi.getState().panels, A, "src"), dir: "src" }),
    );
    // A section's diff, read by the folder and still in flight.
    const section = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, "s1", "head", A, 3, false),
      queryFn: () => new Promise<never>(() => {}),
    });
    onTestFinished(section.subscribe(() => {}));
    const view = renderWithData(<ContentOnly />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(diffRequests()).toEqual([]);
  });

  it("a gated generated file doesn't hold the gate, and its diff isn't asked for", async () => {
    const session = makeSession({
      snapshotId: "s1",
      headFiles: [makeFile(A, { generated: true, additions: 5, deletions: 0 })],
    });
    const view = renderWithData(<ContentOnly />, { client: queryClient, session });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(diffRequests()).toEqual([]);
  });

  it("no discovery read before boot, though the session is known", async () => {
    act(() => useUi.setState({ booted: false }));
    const view = renderWithData(<NewestProbe />, { client: queryClient, session: atS1 });
    await new Promise((r) => setTimeout(r, 100));
    expect(requests.filter((url) => url.includes("/artifacts/newest"))).toEqual([]);
    expect(diffRequests()).toEqual([]);
    act(() => useUi.setState({ booted: true }));
    await waitFor(() => expect(diffRequests(A)).toHaveLength(1));
    expect(requests.filter((url) => url.includes("/artifacts/newest"))).toEqual([]);
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe("1"));
  });

  it("a content read that failed for good isn't read again when the file changes", async () => {
    contentStatus = 409;
    const view = renderWithData(<ContentOnly />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(diffRequests(A)).toHaveLength(1));
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe("error"));
    const reads = () => requests.filter((url) => url.includes("fingerprint="));
    const before = reads().length;
    act(() => setActivePanelPath(B));
    await waitFor(() => expect(diffRequests(B)).toHaveLength(1));
    settleDiff(B);
    await new Promise((r) => setTimeout(r, 150));
    expect(reads()).toHaveLength(before);
  });

  /** The pane's own read of its diff, as `DiffPane` makes it. */
  const Pane = () => {
    useDiff(useUi((state) => state.path));
    return null;
  };

  /** The reader's content on head, for the version the session's snapshot lists. */
  const RefreshedContent = () => {
    const snapshot = useSnapshotId(fixtureRef, { enabled: false });
    const content = useArtifactContent("head", "art1", snapshot === "s2" ? FP_S2 : FP);
    return <p>{content.data?.fingerprint ?? "-"}</p>;
  };
  const newVersion = () => requests.filter((url) => url.includes(`fingerprint=${FP_S2}`));
  /** Pane and reader on head with s1's diff answered, then a Refresh to s2 (its diff held). */
  const refreshed = async (order: "before" | "after") => {
    const view = renderWithData(
      order === "before" ? (
        <>
          <Pane />
          <RefreshedContent />
        </>
      ) : (
        <>
          <RefreshedContent />
          <Pane />
        </>
      ),
      { client: queryClient, session: atS1 },
    );
    await waitFor(() => expect(diffRequests(A).length).toBeGreaterThan(0));
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    act(() => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(newVersion()).toEqual([]);
    return view;
  };

  // The pane creates the new snapshot's diff in its render and starts it in its effect; the
  // reader must wait for it whichever of the two renders first.
  for (const order of ["before", "after"] as const) {
    it(`after a Refresh, content waits for the new snapshot's diff (pane ${order} the reader)`, async () => {
      const view = await refreshed(order);
      settleDiff(A);
      await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
      expect(newVersion()).toHaveLength(1);
    });

    // Replacing a pending diff (a context switch before it answers) must not open it.
    it(`after a Refresh, content waits for a diff that replaces a pending one (pane ${order} the reader)`, async () => {
      const view = await refreshed(order);
      act(() => useUi.setState({ contextOverride: Number.MAX_SAFE_INTEGER }));
      await new Promise((r) => setTimeout(r, 100));
      expect(newVersion()).toEqual([]);
      settleDiff(A);
      await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
      expect(newVersion()).toHaveLength(1);
    });
  }

  it("after a Refresh, content is read once the new snapshot's diff errors", async () => {
    const view = await refreshed("after");
    settleDiff(A, "head", false);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
  });

  it("after a Refresh, content is read once the view no longer reads a diff", async () => {
    const view = await refreshed("after");
    act(() => setActivePanelPath(null));
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
  });

  it("after a Refresh, a file switch doesn't open content before the new file's diff", async () => {
    const view = await refreshed("after");
    act(() => setActivePanelPath(B));
    await new Promise((r) => setTimeout(r, 100));
    expect(newVersion()).toEqual([]);
    settleDiff(B);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
    expect(newVersion()).toHaveLength(1);
  });

  it("the real diff pane and the gate observe one key, the shown one, through every change", async () => {
    const panelId = useUi.getState().panels.active;
    renderWithData(
      <StrictMode>
        <DiffPane panelId={panelId} />
        <ContentOnly />
      </StrictMode>,
      { client: queryClient, session: atS1 },
    );
    // Everything observing a diff of this PR observes exactly the expected key: the pane (and its
    // body) and the gate together, with one live request for it.
    const observesOnly = async (
      snapshot: string,
      scope: string,
      context: number,
      hideWhitespace: boolean,
    ) => {
      const expected = diffKey(fixtureRef, snapshot, scope, A, context, hideWhitespace);
      await waitFor(() => {
        const observed = queryClient
          .getQueryCache()
          .findAll({ queryKey: diffPrefix(fixtureRef) })
          .filter((query) => query.getObserversCount() > 0);
        expect(observed.map((query) => query.queryKey)).toEqual([expected]);
        expect(observed[0]!.getObserversCount()).toBeGreaterThanOrEqual(2);
        expect(liveDiffs(A)).toHaveLength(1);
      });
      expect(requests.filter((url) => url.includes("fingerprint="))).toEqual([]);
    };
    await observesOnly("s1", "head", 3, false);
    act(() => useUi.setState({ contextOverride: 12 }));
    await observesOnly("s1", "head", 12, false);
    act(() => useUi.setState({ hideWhitespace: true }));
    await observesOnly("s1", "head", 12, true);
    act(() => useUi.setState({ scope: C2 }));
    await observesOnly("s1", C2, 12, true);
    act(() => useUi.setState({ scope: "head" }));
    act(() => {
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    });
    await observesOnly("s2", "head", 12, true);
    settleDiff(A);
    // The pane's own text shares the container: the content read is the signal.
    await waitFor(() =>
      expect(requests.filter((url) => url.includes(`fingerprint=${FP}`))).toHaveLength(1),
    );
  });

  it("a quick-retried diff failure holds the gate until a retry answers", async () => {
    queryClient.setQueryDefaults(diffPrefix(fixtureRef), { retryDelay: 0 });
    onTestFinished(() => queryClient.setQueryDefaults(diffPrefix(fixtureRef), {}));
    const view = renderWithData(<ContentOnly />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(liveDiffs(A)).toHaveLength(1));
    settleDiff(A, "head", false, { status: 503 });
    await waitFor(() => expect(diffRequests(A)).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(requests.filter((url) => url.includes("fingerprint="))).toEqual([]);
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP));
  });

  it("a diff whose quick retries run out opens the gate", async () => {
    queryClient.setQueryDefaults(diffPrefix(fixtureRef), { retryDelay: 0 });
    onTestFinished(() => queryClient.setQueryDefaults(diffPrefix(fixtureRef), {}));
    const view = renderWithData(<ContentOnly />, { client: queryClient, session: atS1 });
    for (let attempt = 1; attempt <= 4; attempt++) {
      await waitFor(() => expect(diffRequests(A)).toHaveLength(attempt));
      expect(requests.filter((url) => url.includes("fingerprint="))).toEqual([]);
      settleDiff(A, "head", false, { status: 503 });
    }
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    expect(diffRequests(A)).toHaveLength(4);
  });

  /** The reader as the panel drives it: the list names the version whose content is read. */
  const ContentOf = ({ fingerprint }: { fingerprint: string }) => {
    const content = useArtifactContent("head", "art1", fingerprint);
    return <p>{content.data?.fingerprint ?? "-"}</p>;
  };
  const ListedContent = () => {
    const list = useArtifacts("head", true);
    const fingerprint = list.data?.artifacts[0]?.selected?.fingerprint;
    return fingerprint === undefined ? <p>-</p> : <ContentOf fingerprint={fingerprint} />;
  };
  /** A Refresh as session adoption does it: the new snapshot, the lists cancelled and asked again. */
  const refresh = () =>
    act(() => {
      listFingerprint = FP_S2;
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
      void invalidateArtifactLists(fixtureRef);
    });

  it("a Refresh with the lists read: they may be read again, the new version's content waits for the new diff", async () => {
    const view = renderWithData(<ListedContent />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(liveDiffs(A)).toHaveLength(1));
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    refresh();
    // The narrowed §7 exception: the list already read is read again beside the new diff.
    await waitFor(() =>
      expect(requests.filter((url) => url.includes("/artifacts?scope=head")).length).toBe(2),
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(newVersion()).toEqual([]);
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
    expect(newVersion()).toHaveLength(1);
  });

  it("a Refresh while the first list read is in flight: its restart may go out, content still waits", async () => {
    holdLists = true;
    const view = renderWithData(<ListedContent />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(liveDiffs(A)).toHaveLength(1));
    settleDiff(A);
    await waitFor(() => expect(heldLists.length).toBeGreaterThan(0));
    refresh();
    // Cancelled and asked again: the first read's answer (the old version) doesn't count.
    await waitFor(() =>
      expect(requests.filter((url) => url.includes("/artifacts?scope=head"))).toHaveLength(2),
    );
    holdLists = false;
    answerLists();
    await new Promise((r) => setTimeout(r, 100));
    expect(newVersion()).toEqual([]);
    settleDiff(A);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
    expect(newVersion()).toHaveLength(1);
  });
});
