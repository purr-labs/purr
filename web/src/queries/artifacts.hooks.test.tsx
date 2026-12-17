// The artifact hooks read only while their surface shows, and only for the routed PR.

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, waitFor } from "@testing-library/react";
import { useState } from "react";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ARTIFACT_VERSION_GONE_CODE } from "@purr/api-types";
import { resetAccountRevisionForTests } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { artifactsKey, artifactsNewestKey, diffKey, resolvePrKey, sessionKey } from "./keys.ts";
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
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const path = typeof input === "string" ? input : input instanceof URL ? input.href : "";
        let body: unknown = acting;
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
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await new Promise((r) => setTimeout(r, 100));
    expect(newestRequests).toBe(0);
    settle(true);
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    await new Promise((r) => setTimeout(r, 50));
    expect(newestRequests).toBe(1);
  });

  it("reads the newest list once the diff settles with an error", async () => {
    const settle = diffInFlight();
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await new Promise((r) => setTimeout(r, 100));
    expect(newestRequests).toBe(0);
    settle(false);
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
  });

  it("stays open once the diff has answered: a later file's pending diff doesn't stop a refresh", async () => {
    diffInFlight()(true);
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    useUi.setState({ path: "src/other.ts" });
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

  it("a settled diff another section observes doesn't hold back a shown path with no diff query", async () => {
    // Another file's diff, answered and still observed (a folder view's section, a split panel);
    // the shown file (a gated large or generated one) has no diff query of its own.
    const observer = new QueryObserver(queryClient, {
      queryKey: diffKey(fixtureRef, "s1", "head", "src/other.ts", 3, false),
      queryFn: () => Promise.resolve({ hunks: [] }),
    });
    const stop = observer.subscribe(() => {});
    onTestFinished(stop);
    await waitFor(() =>
      expect(
        queryClient.getQueryState(diffKey(fixtureRef, "s1", "head", "src/other.ts", 3, false))
          ?.status,
      ).toBe("success"),
    );
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
  });

  it("reads the newest list when the view fetches no diff at all", async () => {
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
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

  /**
   * The diff pane's diff of the shown file for the session's snapshot: created while it renders
   * and subscribed only in its effects, as `useQuery` does. The s2 diff is held until `settleS2`.
   */
  let settleS2: (ok?: boolean) => void = () => {};
  const DiffPaneProbe = () => {
    const snapshot = useSnapshotId(fixtureRef, { enabled: false }) ?? "s1";
    useQuery({
      queryKey: diffKey(fixtureRef, snapshot, "head", DIFF_PATH, 3, false),
      queryFn: () =>
        snapshot === "s2"
          ? new Promise<unknown>((resolve, reject) => {
              settleS2 = (ok = true) =>
                ok ? resolve({ hunks: [] }) : reject(new Error("diff failed"));
            })
          : Promise.resolve({ hunks: [] }),
      retry: false,
    });
    return null;
  };

  // A Refresh's new diff is created in the diff pane's render and subscribed in its effects; the
  // gate must wait for it whichever of the two the tree renders (and runs effects for) first.
  for (const order of ["after", "before"] as const) {
    it(`after a Refresh, content waits for the new diff the diff pane renders ${order} the reader`, async () => {
      const view = renderWithData(
        order === "after" ? (
          <>
            <SnapshotContentProbe />
            <DiffPaneProbe />
          </>
        ) : (
          <>
            <DiffPaneProbe />
            <SnapshotContentProbe />
          </>
        ),
        { client: queryClient, session: atS1 },
      );
      await waitFor(() => expect(view.container.textContent).toBe(FP));
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
      await new Promise((r) => setTimeout(r, 100));
      const newVersion = () => requests.filter((url) => url.includes(`fingerprint=${FP_S2}`));
      expect(newVersion()).toEqual([]);
      settleS2();
      await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
      expect(newVersion()).toHaveLength(1);
    });
  }

  // The confirming second judgment must never hold content for good.
  it("after a Refresh, content is read once the new snapshot's diff errors", async () => {
    const view = renderWithData(
      <>
        <SnapshotContentProbe />
        <DiffPaneProbe />
      </>,
      { client: queryClient, session: atS1 },
    );
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    await new Promise((r) => setTimeout(r, 100));
    settleS2(false);
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
  });

  /**
   * The diff pane with a context the test switches (12 lines, then Full), as `useQuery` reads
   * it: a new key's query is created in render, and in its effect the observer leaves the old
   * query (cancelled with a revert, since the fetch reads its signal: pending and idle again)
   * before it joins and fetches the new one. Every s2 diff is held until `settleS2Context`.
   */
  let setContext: (context: number) => void = () => {};
  let hidePane: () => void = () => {};
  const settleS2Context = new Map<number, () => void>();
  const SwitchingDiffPaneProbe = () => {
    const snapshot = useSnapshotId(fixtureRef, { enabled: false }) ?? "s1";
    const [context, setState] = useState(12);
    setContext = setState;
    useQuery({
      queryKey: diffKey(fixtureRef, snapshot, "head", DIFF_PATH, context, false),
      queryFn: ({ signal }) =>
        snapshot === "s2"
          ? new Promise<unknown>((resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")));
              settleS2Context.set(context, () => resolve({ hunks: [] }));
            })
          : Promise.resolve({ hunks: [] }),
      retry: false,
    });
    return null;
  };
  const HideablePane = () => {
    const [shown, setShown] = useState(true);
    hidePane = () => setShown(false);
    return shown ? <SwitchingDiffPaneProbe /> : null;
  };

  // Replacing a pending diff under the same snapshot and scope leaves the cache quiet for a
  // moment (the old query reverted, the new one not yet observed); content must not start then.
  for (const order of ["after", "before"] as const) {
    it(`after a Refresh, content waits for a pending diff replaced under the same snapshot (pane ${order} the reader)`, async () => {
      settleS2Context.clear();
      const view = renderWithData(
        order === "after" ? (
          <>
            <SnapshotContentProbe />
            <SwitchingDiffPaneProbe />
          </>
        ) : (
          <>
            <SwitchingDiffPaneProbe />
            <SnapshotContentProbe />
          </>
        ),
        { client: queryClient, session: atS1 },
      );
      await waitFor(() => expect(view.container.textContent).toBe(FP));
      queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
      await new Promise((r) => setTimeout(r, 100));
      const newVersion = () => requests.filter((url) => url.includes(`fingerprint=${FP_S2}`));
      expect(newVersion()).toEqual([]);
      act(() => setContext(Number.MAX_SAFE_INTEGER));
      await new Promise((r) => setTimeout(r, 100));
      expect(newVersion()).toEqual([]);
      settleS2Context.get(Number.MAX_SAFE_INTEGER)?.();
      await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
      expect(newVersion()).toHaveLength(1);
    });
  }

  // The subscription's quiet answer is confirmed a commit later, never ignored: a pending diff
  // that nothing replaces (its pane closed) still lets content be read.
  it("after a Refresh, content is read once the pending diff's pane goes away", async () => {
    settleS2Context.clear();
    const view = renderWithData(
      <>
        <SnapshotContentProbe />
        <HideablePane />
      </>,
      { client: queryClient, session: atS1 },
    );
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(requests.filter((url) => url.includes(`fingerprint=${FP_S2}`))).toEqual([]);
    act(() => hidePane());
    await waitFor(() => expect(view.container.textContent).toBe(FP_S2));
  });

  /** A diff pane keyed by the shown path, so a file switch remounts it (as folder sections do). */
  const settleByPath = new Map<string, () => void>();
  const PathPane = ({ path }: { path: string }) => {
    const snapshot = useSnapshotId(fixtureRef, { enabled: false }) ?? "s1";
    useQuery({
      queryKey: diffKey(fixtureRef, snapshot, "head", path, 12, false),
      queryFn: ({ signal }) =>
        snapshot === "s2"
          ? new Promise<unknown>((resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")));
              settleByPath.set(path, () => resolve({ hunks: [] }));
            })
          : Promise.resolve({ hunks: [] }),
      retry: false,
    });
    return null;
  };
  const KeyedPane = () => {
    const path = useUi((state) => state.path) ?? "none";
    return <PathPane key={path} path={path} />;
  };

  // A quiet answer confirmed once is used up: a later effect run (a file switch) that finds the
  // cache quiet for a moment (the old pane's diff reverted in the unmount phase, after the gate's
  // cleanup; the new pane not yet subscribed) must confirm it afresh, a commit later.
  it("after a Refresh, a file switch that remounts the pane doesn't open content early", async () => {
    settleByPath.clear();
    const view = renderWithData(
      <>
        <SnapshotContentProbe />
        <KeyedPane />
      </>,
      { client: queryClient, session: atS1 },
    );
    await waitFor(() => expect(view.container.textContent).toBe(FP));
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession({ snapshotId: "s2" }));
    await new Promise((r) => setTimeout(r, 100));
    const newVersion = () => requests.filter((url) => url.includes(`fingerprint=${FP_S2}`));
    expect(newVersion()).toEqual([]);
    act(() => useUi.setState({ path: "src/other.ts" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(newVersion()).toEqual([]);
    settleByPath.get("src/other.ts")?.();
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

  it("content is read when no path is shown", async () => {
    useUi.setState({ path: null });
    const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
  });

  it("content is read when the shown path's diff is never requested", async () => {
    const view = renderWithData(<SnapshotContentProbe />, { client: queryClient, session: atS1 });
    await waitFor(() => expect(view.container.textContent).toBe(FP));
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
