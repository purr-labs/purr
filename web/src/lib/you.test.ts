// "You" as a set (spec §4, PR 5a): the server's set when it sends one, else
// the one login the surface names, and the same array for the same inputs so
// every memo keyed on it holds (I4).

import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { resetAccountRevisionForTests, setAccountRevision } from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { authKey } from "../queries/keys.ts";
import { makeAuth } from "../test/fixtures.tsx";
import { useYou } from "../queries/auth.ts";
import { isYou, NO_ONE, subjectsFor, youOf } from "./you.ts";

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: queryClient }, children);

describe("youOf", () => {
  it("is the server's set when it sends one, else the one login, else no one", () => {
    expect(youOf(makeAuth({ you: ["octocat", "hubot"] }), "octocat")).toEqual(["octocat", "hubot"]);
    expect(youOf(makeAuth(), "octocat")).toEqual(["octocat"]);
    expect(youOf(undefined, "octocat")).toEqual(["octocat"]);
    expect(youOf(makeAuth(), null)).toEqual([]);
    expect(youOf(undefined, null)).toEqual([]);
  });

  it("youOf/useYou return the same array for the same auth.you and for the same fallback login across calls and renders", async () => {
    const auth = makeAuth({ you: ["octocat", "hubot"] });
    expect(youOf(auth, "octocat")).toBe(auth.you);
    expect(youOf(auth, "hubot")).toBe(youOf(auth, "octocat"));
    expect(youOf(undefined, "octocat")).toBe(youOf(makeAuth(), "octocat"));
    expect(youOf(undefined, null)).toBe(youOf(makeAuth(), null));
    expect(youOf(undefined, "hubot")).not.toBe(youOf(undefined, "octocat"));

    // One identity: no `you` in the answer, so the fallback array, the same one every render.
    queryClient.setQueryData(authKey(), makeAuth());
    const { result, rerender } = renderHook(({ viewer }) => useYou(viewer), {
      wrapper,
      initialProps: { viewer: "octocat" },
    });
    const first = result.current;
    expect(first).toEqual(["octocat"]);
    rerender({ viewer: "octocat" });
    expect(result.current).toBe(first);

    // Two identities: the server's set, kept across an equal refetch by structural sharing.
    act(() => {
      queryClient.setQueryData(authKey(), makeAuth({ you: ["octocat", "hubot"] }));
    });
    await vi.waitFor(() => expect(result.current).toEqual(["octocat", "hubot"]));
    const set = result.current;
    act(() => {
      queryClient.setQueryData(authKey(), makeAuth({ you: ["octocat", "hubot"] }));
    });
    rerender({ viewer: "octocat" });
    expect(result.current).toBe(set);
  });
});

describe("useYou", () => {
  it("reads the cached auth answer and asks for nothing, though the answer is stale", async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("{}")));
    vi.stubGlobal("fetch", fetchSpy);
    try {
      queryClient.setQueryData(authKey(), makeAuth({ you: ["octocat", "hubot"] }));
      const { result } = renderHook(() => useYou("octocat"), { wrapper });
      expect(result.current).toEqual(["octocat", "hubot"]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("useYou under the account revision", () => {
  afterEach(() => resetAccountRevisionForTests());

  it("reads the auth answer held under a known revision, and follows a revision change and a changed set", async () => {
    await setAccountRevision("rev-1");
    queryClient.setQueryData(authKey(), makeAuth({ revision: "rev-1", you: ["octocat", "hubot"] }));
    const { result } = renderHook(() => useYou("octocat"), { wrapper });
    expect(result.current).toEqual(["octocat", "hubot"]);

    // A revision change: the answer under the new key is the one read.
    await act(async () => {
      await setAccountRevision("rev-2");
    });
    act(() => {
      queryClient.setQueryData(
        authKey(),
        makeAuth({ revision: "rev-2", you: ["octocat", "work"] }),
      );
    });
    await vi.waitFor(() => expect(result.current).toEqual(["octocat", "work"]));

    // The set changes under the same revision (an identity removed).
    act(() => {
      queryClient.setQueryData(authKey(), makeAuth({ revision: "rev-2" }));
    });
    await vi.waitFor(() => expect(result.current).toEqual(["octocat"]));
  });
});

describe("isYou", () => {
  it("matches any login in the set without case; never for no one or no login", () => {
    expect(isYou("HUBOT", ["octocat", "hubot"])).toBe(true);
    expect(isYou("carol", ["octocat", "hubot"])).toBe(false);
    expect(isYou("octocat", [])).toBe(false);
    expect(isYou(null, ["octocat"])).toBe(false);
    expect(isYou(undefined, ["octocat"])).toBe(false);
  });
});

describe("subjectsFor", () => {
  it("classifies by ref.subjectsKey when auth.subjects is present, falling back to NO_ONE for an unknown key", () => {
    const auth = makeAuth({
      you: ["octocat", "hubot"],
      subjects: {
        github: ["octocat", "hubot", "team:acme/backend"],
        testlocal: ["octocat"],
        empty: [],
      },
    });
    const ghRef = { subjectsKey: "github" };
    const localRef = { subjectsKey: "testlocal" };
    const emptyRef = { subjectsKey: "empty" };
    const missingRef = { subjectsKey: "unregistered" };

    expect(subjectsFor(auth, ghRef, "octocat")).toBe(auth.subjects!.github);
    expect(subjectsFor(auth, localRef, "hubot")).toBe(auth.subjects!.testlocal);
    expect(subjectsFor(auth, emptyRef, "octocat")).toBe(auth.subjects!.empty);
    expect(subjectsFor(auth, missingRef, "octocat")).toBe(NO_ONE);
  });

  it("falls back to youOf when auth.subjects or ref.subjectsKey is absent", () => {
    const singleAuth = makeAuth({ login: "octocat" });
    expect(subjectsFor(singleAuth, { subjectsKey: "github" }, "octocat")).toEqual(["octocat"]);
    expect(subjectsFor(makeAuth({ subjects: { github: ["octocat"] } }), null, "octocat")).toEqual([
      "octocat",
    ]);
    expect(subjectsFor(undefined, { subjectsKey: "testlocal" }, "octocat")).toBe(
      youOf(undefined, "octocat"),
    );
  });
});
