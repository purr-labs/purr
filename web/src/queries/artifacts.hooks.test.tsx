// The artifact hooks read only while their surface shows, and only for the routed PR.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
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
import { actingKey, adoptActing, installPrScope } from "./acting.ts";
import { artifactsKey, artifactsNewestKey, resolvePrKey } from "./keys.ts";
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
