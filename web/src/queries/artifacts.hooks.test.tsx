// The artifact hooks read only while their surface shows, and only for the routed PR.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { QueryObserver } from "@tanstack/react-query";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { ARTIFACT_VERSION_GONE_CODE } from "@purr/api-types";
import { resetAccountRevisionForTests } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { artifactsKey, artifactsNewestKey, diffKey, resolvePrKey } from "./keys.ts";
import { ARTIFACT_FINGERPRINT_FIXTURE as FP } from "../test/fixtures.tsx";
import { useArtifactContent, useArtifacts, useArtifactsNewest } from "./artifacts.ts";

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

  it("reads the newest list when the view fetches no diff at all", async () => {
    const view = renderWithData(<NewestProbe />, { client: queryClient });
    await waitFor(() => expect(view.container.textContent).toBe("1"));
    expect(newestRequests).toBe(1);
  });
});
