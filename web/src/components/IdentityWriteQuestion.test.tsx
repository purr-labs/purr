// The identity write question (spec §8.2): a PR write refused with 409
// `identity-unanswered` asks once per PR who posts, every concurrent write of
// the PR waiting on the same answer; Post as keeps the identity and retries
// once under the original revision, Switch switches and discards.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { prApiPath, type PrActingPayload, type PrRefPayload } from "@purr/api-types";

import { DiscardedResponseError, post, send } from "../api.ts";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { actingKey, ensureActing, installPrScope } from "../queries/acting.ts";
import { resolvePrKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { settleIdentityAnswer, useUi } from "../store.ts";
import { testRef } from "../test/fixtures.tsx";
import { IdentityWriteQuestion } from "./IdentityWriteQuestion.tsx";

// PR scoping reads a provider-named locator (one holding a colon) from the path.
const ref = { ...testRef(7, { locator: "test:L7" }), needsAccount: true };

/** The server has read `ref`'s locator: the change is opened as an account. */
const resolvedRef = (resolved: PrRefPayload): void => {
  queryClient.setQueryData(resolvePrKey("locator", resolved.locator), { ref: resolved });
};
const PR = prApiPath(ref);

const scopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/purr", label: "octo/purr" },
  owner: { key: "octo", label: "octo" },
};

configure({ asyncUtilTimeout: 5000 });

const unanswered: PrActingPayload = {
  identityKey: "u-octo",
  login: "octocat",
  revision: "rev-octo",
  scopes,
  notice: { reason: "default", from: { identityKey: "u-hubot", login: "hubot" } },
  choices: [{ identityKey: "u-mona", login: "mona" }],
};

const json = (status: number, body: unknown, rev: string | null): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(rev === null ? {} : { "x-purr-account": rev }),
    },
  });

interface Call {
  url: string;
  method: string;
  body: unknown;
  revision: string | undefined;
}

const headerOf = (init: RequestInit | undefined, name: string): string | undefined => {
  const headers = init?.headers;
  if (headers === undefined || headers instanceof Headers || Array.isArray(headers)) {
    return undefined;
  }
  return headers[name];
};

let calls: Call[];
let uninstall: (() => void) | undefined;

/** A routed tab's unanswered guess (spec §8.1): no identity it was moved from. */
const guess: PrActingPayload = {
  ...unanswered,
  notice: { reason: "default", from: null },
  remembered: null,
};

/** Answers the acting GET (`answer`) and PUT like the server; `write` answers every other request. */
const stubFetch = (write: (call: Call) => Response, answer: PrActingPayload = unanswered): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const call: Call = {
        url,
        method: (init?.method ?? "GET").toUpperCase(),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        revision: headerOf(init, "X-Purr-Account"),
      };
      calls.push(call);
      if (url === `${PR}/acting` && call.method === "GET")
        return Promise.resolve(json(200, answer, answer.revision));
      if (url === `${PR}/acting` && call.method === "PUT") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
        const { identityKey } = call.body as { identityKey: string };
        const switched: PrActingPayload =
          identityKey === "u-mona"
            ? {
                identityKey,
                login: "mona",
                revision: "rev-mona",
                notice: null,
                choices: [],
                scopes,
              }
            : { ...answer, notice: null };
        return Promise.resolve(json(200, switched, switched.revision));
      }
      return Promise.resolve(write(call));
    }),
  );
};

const refusedFirst = (): ((call: Call) => Response) => {
  const refused = new Set<string>();
  return (call) => {
    if (refused.has(call.url)) return json(200, { url: call.url }, "rev-octo");
    refused.add(call.url);
    return json(409, { error: "unanswered", code: "identity-unanswered" }, "rev-octo");
  };
};

const callsTo = (url: string): Call[] => calls.filter((call) => call.url === url);

/** The tab's answer becomes an unanswered guess, as a routed tab's first answer is. */
const asGuess = async (): Promise<void> => {
  queryClient.clear();
  resolvedRef(ref);
  stubFetch(refusedFirst(), guess);
  await ensureActing(ref);
};

const mount = (): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <IdentityWriteQuestion />
    </QueryClientProvider>,
  );
};

beforeEach(async () => {
  calls = [];
  useUi.setState({ pendingIdentityQuestion: null });
  resolvedRef(ref);
  uninstall = installPrScope();
  stubFetch(refusedFirst());
  await ensureActing(ref);
});

afterEach(() => {
  settleIdentityAnswer(false);
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("the identity write question", () => {
  it("stays unmounted while no write is waiting and mounts lazily on 409 identity-unanswered", async () => {
    mount();
    expect(screen.queryByRole("dialog")).toBeNull();

    const write = post(`${PR}/review/comments`, { body: "hi" });
    write.catch(() => {});
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
  });

  it("a write refused as unanswered asks once and posts after Post as", async () => {
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByRole("heading", { name: "Post as @octocat?" })).toBeTruthy();
    expect(sheet.textContent).toContain(
      "@hubot is no longer signed in to purr. This tab now acts as @octocat.",
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Post as @octocat" }));

    await expect(write).resolves.toEqual({ url: `${PR}/review/comments` });
    const puts = callsTo(`${PR}/acting`).filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.body)).toEqual([{ identityKey: "u-octo" }]);
    const sent = callsTo(`${PR}/review/comments`);
    expect(sent).toHaveLength(2);
    expect(sent.map((call) => call.revision)).toEqual(["rev-octo", "rev-octo"]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("two concurrent writes share one question", async () => {
    mount();
    const first = post(`${PR}/review/comments`, { body: "one" });
    const second = post(`${PR}/review/conversation`, { body: "two" });
    await waitFor(() => {
      expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
      expect(callsTo(`${PR}/review/conversation`)).toHaveLength(1);
    });
    expect(await screen.findAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Post as @octocat" }),
    );

    await expect(first).resolves.toEqual({ url: `${PR}/review/comments` });
    await expect(second).resolves.toEqual({ url: `${PR}/review/conversation` });
    expect(callsTo(`${PR}/acting`).filter((call) => call.method === "PUT")).toHaveLength(1);
  });

  it("Switch discards the write and switches the tab", async () => {
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "Switch to @mona" }));

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    // Never re-routed: the write went out once, as the identity it named.
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
    await waitFor(() =>
      expect(queryClient.getQueryData<PrActingPayload>(actingKey(ref))?.identityKey).toBe("u-mona"),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Cancel discards the write and leaves the tab as it is", async () => {
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(callsTo(`${PR}/acting`).filter((call) => call.method === "PUT")).toHaveLength(0);
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
  });

  it("a late Post as resolution after Cancel does not settle a second queued PR's question", async () => {
    const ref2 = testRef(8, { locator: "test:L8" });
    const PR2 = prApiPath(ref2);
    resolvedRef(ref2);
    let resolveFirstPut!: () => void;
    const firstPut = new Promise<void>((resolve) => {
      resolveFirstPut = resolve;
    });
    const refused = new Set<string>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const call: Call = {
          url,
          method: (init?.method ?? "GET").toUpperCase(),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          revision: headerOf(init, "X-Purr-Account"),
        };
        calls.push(call);
        if ((url === `${PR}/acting` || url === `${PR2}/acting`) && call.method === "GET") {
          return Promise.resolve(json(200, unanswered, unanswered.revision));
        }
        if (url === `${PR}/acting` && call.method === "PUT") {
          return firstPut.then(() =>
            json(200, { ...unanswered, notice: null }, unanswered.revision),
          );
        }
        if (url === `${PR2}/acting` && call.method === "PUT") {
          return Promise.resolve(json(200, { ...unanswered, notice: null }, unanswered.revision));
        }
        if (refused.has(url)) return Promise.resolve(json(200, { url }, "rev-octo"));
        refused.add(url);
        return Promise.resolve(
          json(409, { error: "unanswered", code: "identity-unanswered" }, "rev-octo"),
        );
      }),
    );
    await ensureActing(ref2);
    mount();

    const first = post(`${PR}/review/comments`, { body: "one" });
    const firstSheet = await screen.findByRole("dialog");
    const second = post(`${PR2}/review/comments`, { body: "two" });
    await waitFor(() => expect(callsTo(`${PR2}/review/comments`)).toHaveLength(1));

    // Start Post as on PR 7 (in flight), then Cancel before it resolves.
    fireEvent.click(within(firstSheet).getByRole("button", { name: "Post as @octocat" }));
    fireEvent.click(within(firstSheet).getByRole("button", { name: "Cancel" }));
    await expect(first).rejects.toBeInstanceOf(DiscardedResponseError);

    // PR 8's queued question opens next.
    await waitFor(() =>
      expect(useUi.getState().pendingIdentityQuestion?.pr.locator).toBe(ref2.locator),
    );

    // PR 7's late PUT resolves: it must NOT settle PR 8's open question.
    resolveFirstPut();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useUi.getState().pendingIdentityQuestion?.pr.locator).toBe(ref2.locator);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(callsTo(`${PR2}/review/comments`)).toHaveLength(1);

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await expect(second).rejects.toBeInstanceOf(DiscardedResponseError);
  });

  it("a write refused with identity-unanswered asks once and retries after Post", async () => {
    await asGuess();
    mount();
    const first = post(`${PR}/review/comments`, { body: "one" });
    const second = post(`${PR}/review/conversation`, { body: "two" });
    await waitFor(() => {
      expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
      expect(callsTo(`${PR}/review/conversation`)).toHaveLength(1);
    });
    const [sheet, ...others] = await screen.findAllByRole("dialog");
    expect(others).toHaveLength(0);
    expect(within(sheet!).getByRole("heading", { name: "Post as @octocat?" })).toBeTruthy();
    expect(sheet!.textContent).not.toContain("no longer signed in");
    fireEvent.click(within(sheet!).getByRole("button", { name: "Post as @octocat" }));

    await expect(first).resolves.toEqual({ url: `${PR}/review/comments` });
    await expect(second).resolves.toEqual({ url: `${PR}/review/conversation` });
    const puts = callsTo(`${PR}/acting`).filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.body)).toEqual([{ identityKey: "u-octo" }]);
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(2);
    expect(callsTo(`${PR}/review/conversation`)).toHaveLength(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Post with a scope sends remember and retries the write once", async () => {
    await asGuess();
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    const scope = within(sheet).getByRole("group", { name: "Remember" });
    expect(
      within(scope).getByRole("radio", { name: "This tab" }).getAttribute("aria-checked"),
    ).toBe("true");
    const repoRadio = within(scope).getByRole("radio", { name: "octo/purr" });
    expect(repoRadio.getAttribute("title")).toBe("octo/purr");
    fireEvent.click(repoRadio);
    fireEvent.click(within(sheet).getByRole("button", { name: "Post as @octocat" }));

    await expect(write).resolves.toEqual({ url: `${PR}/review/comments` });
    const puts = callsTo(`${PR}/acting`).filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.body)).toEqual([{ identityKey: "u-octo", remember: "repo" }]);
    const sent = callsTo(`${PR}/review/comments`);
    expect(sent.map((call) => call.revision)).toEqual(["rev-octo", "rev-octo"]);
  });

  it("Switch with a scope sends remember for the chosen identity and discards the write", async () => {
    await asGuess();
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    const ownerRadio = within(sheet).getByRole("radio", { name: "Everything under octo" });
    expect(ownerRadio.getAttribute("title")).toBe("Everything under octo");
    fireEvent.click(ownerRadio);
    fireEvent.click(within(sheet).getByRole("button", { name: "Switch to @mona" }));

    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
    const puts = callsTo(`${PR}/acting`).filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.body)).toEqual([{ identityKey: "u-mona", remember: "owner" }]);
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("truncates long logins in the question title and Post button with full @login in title/aria-label and uses explicit scope labels", async () => {
    const longLogin = "the-octocat-has-a-remarkably-long-login";
    queryClient.clear();
    resolvedRef(ref);
    stubFetch(refusedFirst(), { ...guess, login: longLogin });
    await ensureActing(ref);
    mount();

    const write = post(`${PR}/review/comments`, { body: "hi" });
    write.catch(() => {});
    const sheet = await screen.findByRole("dialog");

    const heading = within(sheet).getByRole("heading", { name: `Post as @${longLogin}?` });
    expect(heading.getAttribute("title")).toBe(`Post as @${longLogin}?`);
    expect(heading.getAttribute("aria-label")).toBe(`Post as @${longLogin}?`);
    expect(heading.textContent).toBe(`Post as @${longLogin}?`);

    const postBtn = within(sheet).getByRole("button", { name: `Post as @${longLogin}` });
    expect(postBtn.getAttribute("title")).toBe(`Post as @${longLogin}`);
    expect(postBtn.getAttribute("aria-label")).toBe(`Post as @${longLogin}`);
    expect(postBtn.querySelector("[data-identity-label-login]")?.textContent).toBe(`@${longLogin}`);

    expect(sheet.textContent).toContain(`This tab acts as @${longLogin}.`);

    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
  });

  it("IdentityWriteQuestion renders repo-involvement", async () => {
    queryClient.clear();
    resolvedRef(ref);
    stubFetch(refusedFirst(), { ...guess, notice: { reason: "repo-involvement", from: null } });
    await ensureActing(ref);
    mount();

    const write = post(`${PR}/review/comments`, { body: "hi" });
    write.catch(() => {});
    const sheet = await screen.findByRole("dialog");
    expect(sheet.textContent).toContain(
      "This tab acts as @octocat, which has worked in octo/purr before.",
    );
    fireEvent.click(within(sheet).getByRole("button", { name: "Cancel" }));
    await expect(write).rejects.toBeInstanceOf(DiscardedResponseError);
  });

  it("the question remembers the chosen scope", async () => {
    const writeAccessGuess: PrActingPayload = {
      ...guess,
      notice: { reason: "write-access", from: null },
    };
    let refuseRemember = false;
    const installGuess = async (): Promise<void> => {
      calls = [];
      queryClient.clear();
      resolvedRef(ref);
      const refused = refusedFirst();
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const call: Call = {
            url,
            method: (init?.method ?? "GET").toUpperCase(),
            body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
            revision: headerOf(init, "X-Purr-Account"),
          };
          calls.push(call);
          if (url === `${PR}/acting` && call.method === "GET") {
            return Promise.resolve(json(200, writeAccessGuess, writeAccessGuess.revision));
          }
          if (url === `${PR}/acting` && call.method === "PUT") {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
            const { identityKey, remember } = call.body as {
              identityKey: string;
              remember?: "repo" | "owner";
            };
            const isMona = identityKey === "u-mona";
            const login = isMona ? "mona" : "octocat";
            const revision = isMona ? "rev-mona" : "rev-octo";
            const answered: PrActingPayload = {
              identityKey,
              login,
              revision,
              scopes,
              notice: null,
              choices: isMona
                ? [{ identityKey: "u-octo", login: "octocat" }]
                : writeAccessGuess.choices,
              remembered:
                remember !== undefined && !refuseRemember
                  ? { scope: remember, identityKey, login }
                  : null,
              ...(refuseRemember && remember !== undefined ? { rememberRefused: true } : {}),
            };
            return Promise.resolve(json(200, answered, answered.revision));
          }
          return Promise.resolve(refused(call));
        }),
      );
      await ensureActing(ref);
    };

    useUi.setState({ toast: null });
    await installGuess();
    mount();

    // 1. Choosing repo scope + Post as remembers for the repo and retries the write once.
    const repoWrite = post(`${PR}/review/comments`, { body: "repo-scoped" });
    let sheet = await screen.findByRole("dialog");
    expect(sheet.textContent).toContain("This tab acts as @octocat, which can write to octo/purr.");
    let scopeGroup = within(sheet).getByRole("group", { name: "Remember" });
    expect(
      within(scopeGroup).getByRole("radio", { name: "This tab" }).getAttribute("aria-checked"),
    ).toBe("true");
    const repoRadio = within(scopeGroup).getByRole("radio", { name: "octo/purr" });
    expect(repoRadio.getAttribute("title")).toBe("octo/purr");
    fireEvent.click(repoRadio);
    expect(repoRadio.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(sheet).getByRole("button", { name: "Post as @octocat" }));

    await expect(repoWrite).resolves.toEqual({ url: `${PR}/review/comments` });
    expect(
      callsTo(`${PR}/acting`)
        .filter((call) => call.method === "PUT")
        .map((call) => call.body),
    ).toEqual([{ identityKey: "u-octo", remember: "repo" }]);
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(ref))?.remembered).toEqual({
      scope: "repo",
      identityKey: "u-octo",
      login: "octocat",
    });
    expect(useUi.getState().toast).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 2. Next question resets Remember to This tab; choosing owner scope + Switch remembers for the owner and discards.
    await installGuess();
    const ownerWrite = post(`${PR}/review/comments`, { body: "owner-scoped" });
    sheet = await screen.findByRole("dialog");
    scopeGroup = within(sheet).getByRole("group", { name: "Remember" });
    expect(
      within(scopeGroup).getByRole("radio", { name: "This tab" }).getAttribute("aria-checked"),
    ).toBe("true");
    const ownerRadio = within(scopeGroup).getByRole("radio", { name: "Everything under octo" });
    fireEvent.click(ownerRadio);
    expect(ownerRadio.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(sheet).getByRole("button", { name: "Switch to @mona" }));

    await expect(ownerWrite).rejects.toBeInstanceOf(DiscardedResponseError);
    expect(
      callsTo(`${PR}/acting`)
        .filter((call) => call.method === "PUT")
        .map((call) => call.body),
    ).toEqual([{ identityKey: "u-mona", remember: "owner" }]);
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(ref))?.remembered).toEqual({
      scope: "owner",
      identityKey: "u-mona",
      login: "mona",
    });
    expect(callsTo(`${PR}/review/comments`)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // 3. When the server cannot persist the chosen scope (rememberRefused), the post still lands and a toast says so.
    refuseRemember = true;
    await installGuess();
    const refusedRememberWrite = post(`${PR}/review/comments`, { body: "refused-remember" });
    sheet = await screen.findByRole("dialog");
    scopeGroup = within(sheet).getByRole("group", { name: "Remember" });
    fireEvent.click(within(scopeGroup).getByRole("radio", { name: "octo/purr" }));
    fireEvent.click(within(sheet).getByRole("button", { name: "Post as @octocat" }));

    await expect(refusedRememberWrite).resolves.toEqual({ url: `${PR}/review/comments` });
    expect(useUi.getState().toast?.message).toBe(
      "Couldn't remember @octocat for octo/purr. Only this tab acts as @octocat.",
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("PATCH and DELETE writes refused with identity-unanswered prompt once and retry cleanly", async () => {
    await asGuess();
    mount();
    const edit = send("PATCH", `${PR}/review/description`, { body: "updated", base: "old" });
    const remove = send("DELETE", `${PR}/review/assignees`, { login: "mona" });
    await waitFor(() => {
      expect(callsTo(`${PR}/review/description`)).toHaveLength(1);
      expect(callsTo(`${PR}/review/assignees`)).toHaveLength(1);
    });
    const [sheet, ...others] = await screen.findAllByRole("dialog");
    expect(others).toHaveLength(0);
    fireEvent.click(within(sheet!).getByRole("button", { name: "Post as @octocat" }));

    await expect(edit).resolves.toEqual({ url: `${PR}/review/description` });
    await expect(remove).resolves.toEqual({ url: `${PR}/review/assignees` });
    expect(callsTo(`${PR}/review/description`).map((c) => c.method)).toEqual(["PATCH", "PATCH"]);
    expect(callsTo(`${PR}/review/assignees`).map((c) => c.method)).toEqual(["DELETE", "DELETE"]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
