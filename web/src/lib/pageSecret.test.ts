// The secret purr opens its page with: out of the address bar before anything reads it, kept for
// this address alone, and sent with the AI requests, which are all that need it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PAGE_SECRET_HEADER, PAGE_SECRET_PARAM, prApiPath } from "@purr/api-types";

import { clientFetch } from "./clientFetch.ts";
import { takePageSecret } from "./pageSecret.ts";

const secretOf = (letter: string): string => `${letter}_-9`.padEnd(43, letter);
const AI = `${prApiPath({ locator: "github:github.com:o/r#1" })}/ai/conversations`;

const fetched = vi.fn(async (_path: string, _init?: RequestInit) => new Response("{}"));

const reset = (): void => {
  localStorage.clear();
  history.replaceState(null, "", "/");
};
beforeEach(() => {
  reset();
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => {
  reset();
  vi.unstubAllGlobals();
});

/** The secret a request for `path` names. */
const sentTo = async (path: string): Promise<string | null> => {
  await clientFetch(path);
  return new Headers(fetched.mock.lastCall?.[1]?.headers).get(PAGE_SECRET_HEADER);
};

const openAt = (hash: string): void => {
  history.replaceState({ kept: true }, "", `/${hash}`);
  takePageSecret();
};

it("is taken out of the address, whose rest stays as it was, and sent from then on", async () => {
  const [a, b, c] = [secretOf("a"), secretOf("b"), secretOf("c")];
  for (const [hash, secret, rest] of [
    [`#${PAGE_SECRET_PARAM}=${a}`, a, ""],
    [`#${PAGE_SECRET_PARAM}=${b}&pr=a%2Fb%231&file=x+y`, b, "#pr=a%2Fb%231&file=x+y"],
    [`#pr=a%2Fb%231&${PAGE_SECRET_PARAM}=${c}&file=x`, c, "#pr=a%2Fb%231&file=x"],
  ] as const) {
    openAt(hash);
    expect(location.hash).toBe(rest);
    expect(history.state).toEqual({ kept: true });
    expect(await sentTo(AI)).toBe(secret);
  }
});

it("goes with the AI requests alone", async () => {
  openAt(`#${PAGE_SECRET_PARAM}=${secretOf("a")}`);
  expect(await sentTo("/api/ai/settings")).toBe(secretOf("a"));
  expect(await sentTo(`${AI}/x/turns/y/stream?after=3`)).toBe(secretOf("a"));
  for (const path of [
    "/api/auth",
    "/api/repos/ai/ai/ai/x",
    `${prApiPath({ locator: "github:github.com:ai/ai#1" })}/session?path=/ai/`,
  ]) {
    expect(await sentTo(path), path).toBeNull();
  }
});

it("is kept when the page is opened without one, or with something that is none", async () => {
  openAt(`#${PAGE_SECRET_PARAM}=${secretOf("a")}`);
  openAt("#pr=x");
  expect(location.hash).toBe("#pr=x");
  for (const wrong of [
    "",
    "short",
    `${secretOf("b")}x`,
    `${secretOf("b")}%20`,
    "x".repeat(99_999),
  ]) {
    openAt(`#pr=x&${PAGE_SECRET_PARAM}=${wrong}`);
    expect(location.hash).toBe("#pr=x");
    expect(await sentTo(AI)).toBe(secretOf("a"));
  }
});

it("sends nothing when purr never gave it one, or what is stored is none", async () => {
  expect(await sentTo(AI)).toBeNull();
  localStorage.setItem("purr.page", "x".repeat(99_999));
  expect(await sentTo(AI)).toBeNull();
});
