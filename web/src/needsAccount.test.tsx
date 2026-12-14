// A change a local provider serves needs no GitHub account: it is opened signed out, asks for no
// acting answer, names no identity or account, and shows no account picker. A change whose ref is
// not held yet is read from the server before anything of an account is asked for it.

import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { configure, render, renderHook, screen, waitFor } from "@testing-library/react";
import {
  prApiPath,
  type PrActingPayload,
  type PrRefPayload,
  type PrResolveResult,
} from "@purr/api-types";

import { ApiError, api, resetAccountRevisionForTests, setAccountRevision } from "./api.ts";
import { IdentityChip } from "./components/IdentityChip.tsx";
import { IdentityWriteQuestion } from "./components/IdentityWriteQuestion.tsx";
import { presenceActingOf } from "./lib/presence.ts";
import { actingKey, ensureActing, installPrScope } from "./queries/acting.ts";
import { useSignInScreen } from "./queries/auth.ts";
import { authKey, resolvePrKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { awaitIdentityAnswer, settleIdentityAnswer, useUi } from "./store.ts";
import { makeAuth, resetUi } from "./test/fixtures.tsx";

configure({ asyncUtilTimeout: 5000 });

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

const localRef: PrRefPayload = {
  locator: "testlocal:acme/api#11",
  repoPath: "acme/api",
  repoName: "api",
  repoOwner: "acme",
  number: 11,
  needsAccount: false,
  subjectsKey: "testlocal",
  webLinks: false,
};

const acting: PrActingPayload = {
  identityKey: "u-hubot",
  scopes: {
    repo: { key: "acme/api", label: "acme/api" },
    owner: { key: "acme", label: "acme" },
  },
  login: "hubot",
  revision: "rev-hubot",
  notice: null,
  choices: [{ identityKey: "u-octo", login: "octocat" }],
};

interface Call {
  path: string;
  method: string;
  identity: string | null;
  account: string | null;
}

let calls: Call[] = [];

const json = (body: unknown, status = 200, revision?: string): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(revision === undefined ? {} : { "x-purr-account": revision }),
    },
  });

/** Answers each request by its path, recording what it named. */
const stubNetwork = (answer: (path: string, method: string) => Response): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      const path = input;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({
        path,
        method,
        identity: headers.get("x-purr-identity"),
        account: headers.get("x-purr-account"),
      });
      return Promise.resolve(answer(path, method));
    }),
  );
};

const resolveAs =
  (result: PrResolveResult) =>
  (path: string): Response | undefined =>
    path === "/api/prs/resolve" ? json(result) : undefined;

let uninstall: (() => void) | undefined;

beforeEach(() => {
  calls = [];
  resetUi({ pr: null, tabs: [] });
  queryClient.clear();
  uninstall = installPrScope();
});

afterEach(() => {
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
  resetUi({ pr: null, tabs: [] });
});

describe("a change that needs no account", () => {
  it("is read with no acting request and no identity or account header, beside a GitHub change that is", async () => {
    resetUi({ pr: localRef, tabs: [localRef, githubRef] });
    // Both could be named as an account if they were asked as one.
    await setAccountRevision("rev-global");
    queryClient.setQueryData(actingKey(localRef), { ...acting, previousRevision: null });
    stubNetwork((path) =>
      path.endsWith("/acting")
        ? json(acting, 200, "rev-hubot")
        : json({ ok: true }, 200, "rev-hubot"),
    );

    await api(`${prApiPath(localRef)}/session`);
    expect(calls.map((call) => call.path)).toEqual([`${prApiPath(localRef)}/session`]);
    expect(calls[0]).toMatchObject({ identity: null, account: null });

    calls = [];
    await api(`${prApiPath(githubRef)}/session`);
    expect(calls.map((call) => call.path)).toEqual([
      `${prApiPath(githubRef)}/acting`,
      `${prApiPath(githubRef)}/session`,
    ]);
    expect(calls[1]?.identity).toBe("u-hubot");
  });

  it("has no acting answer to ensure, however it is asked for", async () => {
    resetUi({ pr: localRef, tabs: [localRef] });
    stubNetwork(() => json(acting, 200, "rev-hubot"));
    expect(await ensureActing(localRef)).toBeNull();
    expect(await ensureActing({ locator: localRef.locator })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("alone names no acting entry in the presence record", () => {
    queryClient.setQueryData(actingKey(localRef), { ...acting, previousRevision: null });
    expect(presenceActingOf([localRef], { [localRef.locator]: "u-hubot" })).toBeUndefined();
  });

  it("is not named in the presence record's acting entry beside a GitHub change", () => {
    queryClient.setQueryData(actingKey(githubRef), { ...acting, previousRevision: null });
    queryClient.setQueryData(actingKey(localRef), { ...acting, previousRevision: null });
    expect(
      presenceActingOf([githubRef, localRef], {
        [githubRef.locator]: "u-hubot",
        [localRef.locator]: "u-hubot",
      }),
    ).toEqual({ [githubRef.locator]: "u-hubot" });
  });

  it("opens with no sign-in screen while signed out; a GitHub change beside it still gets it", () => {
    const auth = makeAuth({ state: "signed-out", anyCanAct: undefined });
    queryClient.setQueryData(authKey(), auth);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    resetUi({ pr: localRef, tabs: [localRef, githubRef] });
    const view = renderHook(() => useSignInScreen(auth, undefined), { wrapper });
    expect(view.result.current).toBe(false);

    useUi.setState({ pr: githubRef });
    view.rerender();
    expect(view.result.current).toBe(true);
  });

  it("shows no identity chip, where a GitHub change with a choice shows one", async () => {
    queryClient.setQueryData(
      authKey(),
      makeAuth({
        identities: [
          {
            identityKey: "u-octo",
            login: "octocat",
            source: "token",
            status: "available",
            confirmed: true,
          },
          {
            identityKey: "u-hubot",
            login: "hubot",
            source: "token",
            status: "available",
            confirmed: true,
          },
        ],
      }),
    );
    queryClient.setQueryData(actingKey(githubRef), { ...acting, previousRevision: null });
    queryClient.setQueryData(actingKey(localRef), { ...acting, previousRevision: null });
    resetUi({ pr: githubRef, tabs: [githubRef, localRef] });
    const chipOf = (pr: PrRefPayload) =>
      render(
        <QueryClientProvider client={queryClient}>
          <IdentityChip pr={pr} />
        </QueryClientProvider>,
      );
    const github = chipOf(githubRef);
    await screen.findByRole("button", { name: "This tab acts as @hubot" });
    github.unmount();

    const local = chipOf(localRef);
    expect(local.container.textContent).toBe("");
    expect(screen.queryByRole("button", { name: "This tab acts as @hubot" })).toBeNull();
  });

  it("is never asked which identity writes, where a GitHub change is", async () => {
    const unanswered = { ...acting, notice: { reason: "write-access", from: null } };
    queryClient.setQueryData(actingKey(githubRef), { ...unanswered, previousRevision: null });
    queryClient.setQueryData(actingKey(localRef), { ...unanswered, previousRevision: null });
    resetUi({ pr: githubRef, tabs: [githubRef, localRef] });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <IdentityWriteQuestion />
      </QueryClientProvider>,
    );
    void awaitIdentityAnswer(githubRef);
    await screen.findByRole("dialog");
    settleIdentityAnswer(false);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    void awaitIdentityAnswer(localRef);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("dialog")).toBeNull();
    settleIdentityAnswer(false);
    view.unmount();
  });
});

describe("a change no held ref names", () => {
  it("is read from the server before anything of an account is asked, then asked as it says", async () => {
    stubNetwork((path) => {
      const resolved = resolveAs({ ref: localRef })(path);
      return resolved ?? json({ ok: true }, 200, "rev-hubot");
    });
    await api(`${prApiPath(localRef)}/review`);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/prs/resolve",
      `${prApiPath(localRef)}/review`,
    ]);
    expect(calls[1]).toMatchObject({ identity: null, account: null });

    calls = [];
    queryClient.clear();
    stubNetwork((path) => {
      const resolved = resolveAs({ ref: githubRef })(path);
      return resolved ?? (path.endsWith("/acting") ? json(acting, 200, "rev-hubot") : json({}));
    });
    await api(`${prApiPath(githubRef)}/review`);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/prs/resolve",
      `${prApiPath(githubRef)}/acting`,
      `${prApiPath(githubRef)}/review`,
    ]);
  });

  it("is refused, with nothing asked of it, when the server does not resolve it", async () => {
    stubNetwork((path) => {
      const resolved = resolveAs({
        ref: null,
        refusal: "unresolved",
        reason: "no such change",
      })(path);
      return resolved ?? json({}, 500);
    });
    const failure = await api(`${prApiPath(localRef)}/review`).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 404, code: "change-unavailable" });
    expect(calls.map((call) => call.path)).toEqual(["/api/prs/resolve"]);
  });

  it("does not take a read that failed for a refusal", async () => {
    stubNetwork(() => json({ error: "boom" }, 400));
    const failure = await api(`${prApiPath(localRef)}/review`).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).not.toMatchObject({ code: "change-unavailable" });
  });

  it("is a tab restored without the field, which learns it from the server and asks for no account", async () => {
    const bare = { locator: localRef.locator };
    resetUi({ pr: bare, tabs: [bare] });
    stubNetwork((path) => resolveAs({ ref: localRef })(path) ?? json({}));
    await api(`${prApiPath(bare)}/review`);
    expect(calls.some((call) => call.path.endsWith("/acting"))).toBe(false);
  });
});

describe("a change on screen that its ref does not name yet, while signed out", () => {
  const signedOut = () => {
    const auth = makeAuth({ state: "signed-out", anyCanAct: undefined });
    queryClient.setQueryData(authKey(), auth);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return renderHook(() => useSignInScreen(auth, undefined), { wrapper });
  };

  /** Answers the resolve read once `answer` is called; everything else as `{}`. */
  const heldResolve = (): ((result: PrResolveResult | null) => void) => {
    let answer: (response: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => (input === "/api/prs/resolve" ? held : Promise.resolve(json({})))),
    );
    return (result) => answer(result === null ? json({ error: "boom" }, 500) : json(result));
  };

  it("is opening, never the sign-in screen, until the server says it needs no account", async () => {
    const answer = heldResolve();
    const bare = { locator: localRef.locator };
    resetUi({ pr: bare, tabs: [bare] });
    const seen: boolean[] = [];
    const view = signedOut();
    seen.push(view.result.current);
    await new Promise((resolve) => setTimeout(resolve, 20));
    view.rerender();
    seen.push(view.result.current);
    answer({ ref: localRef });
    await waitFor(() =>
      expect(queryClient.getQueryState(resolvePrKey("locator", localRef.locator))?.status).toBe(
        "success",
      ),
    );
    view.rerender();
    seen.push(view.result.current);
    expect(seen).toEqual([false, false, false]);
  });

  it("a GitHub change gets the screen once the server says it needs an account", async () => {
    const answer = heldResolve();
    const bare = { locator: githubRef.locator };
    resetUi({ pr: bare, tabs: [bare] });
    const view = signedOut();
    expect(view.result.current).toBe(false);
    answer({ ref: githubRef });
    await waitFor(() => {
      view.rerender();
      expect(view.result.current).toBe(true);
    });
  });

  it("gets the screen when the server does not resolve it, or the read fails", async () => {
    for (const result of [
      { ref: null, refusal: "unresolved", reason: "no such change" } as const,
      null,
    ]) {
      queryClient.clear();
      const answer = heldResolve();
      const bare = { locator: githubRef.locator };
      resetUi({ pr: bare, tabs: [bare] });
      const view = signedOut();
      expect(view.result.current).toBe(false);
      answer(result);
      await waitFor(() => {
        view.rerender();
        expect(view.result.current).toBe(true);
      });
      view.unmount();
    }
  });
});
