// The artifact reads' URLs, their polling, and what makes their cached answers stale.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_VERSION_GONE_CODE, prApiPath } from "@purr/api-types";
import { ApiError } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import {
  ARTIFACT_FINGERPRINT_FIXTURE,
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
} from "../test/fixtures.tsx";
import {
  ARTIFACTS_POLL_INTERVAL_MS,
  artifactContentQuery,
  artifactFrameUrl,
  artifactsNewestQuery,
  artifactsQuery,
  invalidateArtifactLists,
  pollUnlessTerminal,
} from "./artifacts.ts";
import { isTerminalError } from "./define.ts";
import { artifactContentKey, artifactsKey, artifactsNewestKey, artifactsPrefix } from "./keys.ts";

const base = prApiPath(fixtureRef);
const FP = ARTIFACT_FINGERPRINT_FIXTURE;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const stubFetch = (answer: () => Response = () => json(makeArtifactsPayload([]))) => {
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(answer());
    }),
  );
  return urls;
};

const pathOf = (url: string): string => url.replace(/^https?:\/\/[^/]+/, "");

beforeEach(() => queryClient.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
});

describe("artifact URLs", () => {
  it("newest asks /artifacts/newest", async () => {
    const urls = stubFetch();
    await queryClient.fetchQuery(artifactsNewestQuery(fixtureRef));
    expect(urls.map(pathOf)).toEqual([`${base}/artifacts/newest`]);
  });

  it("a scoped list asks /artifacts?scope=, encoded, with an empty scope meaning head", async () => {
    const urls = stubFetch();
    await queryClient.fetchQuery(artifactsQuery(fixtureRef, "since:abc/def"));
    await queryClient.fetchQuery(artifactsQuery(fixtureRef, ""));
    expect(urls.map(pathOf)).toEqual([
      `${base}/artifacts?scope=${encodeURIComponent("since:abc/def")}`,
      `${base}/artifacts?scope=head`,
    ]);
  });

  it("content asks the key, fingerprint and scope", async () => {
    const urls = stubFetch(() => json({ key: "k1", fingerprint: FP, format: "unsupported" }));
    await queryClient.fetchQuery(artifactContentQuery(fixtureRef, "head", "k1", FP, null));
    expect(urls.map(pathOf)).toEqual([`${base}/artifacts/k1/content?fingerprint=${FP}&scope=head`]);
  });

  it("the frame URL is built from the preview token", () => {
    expect(artifactFrameUrl(fixtureRef, "tok.en-1")).toBe(`${base}/artifact-frame/tok.en-1`);
  });
});

describe("artifact freshness", () => {
  const intervalOf = (def: { meta: unknown }, error: unknown): number | false =>
    pollUnlessTerminal({ options: { meta: def.meta }, state: { error } });

  it("both lists poll every minute and stop on a terminal error", () => {
    const terminal = new ApiError("gone", 404);
    expect(isTerminalError(terminal)).toBe(true);
    for (const def of [artifactsNewestQuery(fixtureRef), artifactsQuery(fixtureRef, "head")]) {
      expect(intervalOf(def, null)).toBe(ARTIFACTS_POLL_INTERVAL_MS);
      expect(intervalOf(def, terminal)).toBe(false);
    }
  });

  it("the lists are live and content is immutable", () => {
    expect(artifactsNewestQuery(fixtureRef).meta.class).toBe("live");
    expect(artifactsQuery(fixtureRef, "head").meta.class).toBe("live");
    const content = artifactContentQuery(fixtureRef, "head", "k1", FP, null);
    expect(content.meta.class).toBe("resolution");
    expect(content.staleTime).toBe(Number.POSITIVE_INFINITY);
  });

  it("content is keyed by key and fingerprint, not by scope", () => {
    expect(artifactContentQuery(fixtureRef, "head", "k1", FP, null).queryKey).toEqual(
      artifactContentQuery(fixtureRef, "since:x", "k1", FP, null).queryKey,
    );
  });

  it("a version gone on content invalidates the lists", async () => {
    queryClient.setQueryData(
      artifactsNewestKey(fixtureRef),
      makeArtifactsPayload([makeArtifact()]),
    );
    queryClient.setQueryData(artifactsKey(fixtureRef, "head"), makeArtifactsPayload([]));
    stubFetch(() => json({ error: "gone", code: ARTIFACT_VERSION_GONE_CODE }, 409));
    await expect(
      queryClient.fetchQuery(artifactContentQuery(fixtureRef, "head", "k1", FP, null)),
    ).rejects.toMatchObject({ code: ARTIFACT_VERSION_GONE_CODE });
    expect(queryClient.getQueryState(artifactsNewestKey(fixtureRef))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(artifactsKey(fixtureRef, "head"))?.isInvalidated).toBe(true);
  });

  it("a version gone leaves the content query itself alone", async () => {
    const content = artifactContentKey(fixtureRef, "k1", FP, null);
    queryClient.setQueryData(content, {});
    queryClient.setQueryData(artifactsNewestKey(fixtureRef), makeArtifactsPayload([]));
    await invalidateArtifactLists(fixtureRef);
    expect(queryClient.getQueryState(content)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(artifactsNewestKey(fixtureRef))?.isInvalidated).toBe(true);
  });

  it("another failure on content leaves the lists alone", async () => {
    queryClient.setQueryData(artifactsNewestKey(fixtureRef), makeArtifactsPayload([]));
    stubFetch(() => json({ error: "nope", code: "artifacts-unavailable" }, 404));
    await expect(
      queryClient.fetchQuery(artifactContentQuery(fixtureRef, "head", "k1", FP, null)),
    ).rejects.toBeInstanceOf(ApiError);
    expect(queryClient.getQueryState(artifactsNewestKey(fixtureRef))?.isInvalidated).toBe(false);
  });

  it("the prefix covers every artifact key of the PR, and no other PR's", () => {
    const keys = [
      artifactsNewestKey(fixtureRef),
      artifactsKey(fixtureRef, "head"),
      artifactContentKey(fixtureRef, "k1", FP, null),
    ];
    const prefix = artifactsPrefix(fixtureRef);
    for (const key of keys) expect(key.slice(0, prefix.length)).toEqual([...prefix]);
    expect(artifactsPrefix("other")).not.toEqual(prefix);
  });
});
