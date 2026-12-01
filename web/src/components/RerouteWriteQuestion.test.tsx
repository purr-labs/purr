// The re-route question (spec §8.2): a PR write refused with 409
// `identity-rerouted` asks once per PR who posts, every concurrent write of
// the PR waiting on the same answer; Post as keeps the new identity and
// retries once under the original revision, Switch switches and discards.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PrActingPayload } from "@purr/api-types";

import { DiscardedResponseError, post, resetAccountRevisionForTests } from "../api.ts";
import { actingKey, ensureActing, installPrScope } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import { settleRerouteAnswer, useUi } from "../store.ts";
import { fixtureRef } from "../test/fixtures.tsx";
import { RerouteWriteQuestion } from "./RerouteWriteQuestion.tsx";

const PR = "/api/pr/octo/purr/7";

const rerouted: PrActingPayload = {
  userId: "u-octo",
  login: "octocat",
  revision: "rev-octo",
  notice: { kind: "rerouted", from: { userId: "u-hubot", login: "hubot" } },
  choices: [{ userId: "u-mona", login: "mona" }],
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

/** Answers the acting GET and PUT like the server; `write` answers every other request. */
const stubFetch = (write: (call: Call) => Response): void => {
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
        return Promise.resolve(json(200, rerouted, rerouted.revision));
      if (url === `${PR}/acting` && call.method === "PUT") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
        const { userId } = call.body as { userId: string };
        const answer: PrActingPayload =
          userId === "u-mona"
            ? { userId, login: "mona", revision: "rev-mona", notice: null, choices: [] }
            : { ...rerouted, notice: null };
        return Promise.resolve(json(200, answer, answer.revision));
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
    return json(409, { error: "re-routed", code: "identity-rerouted" }, "rev-octo");
  };
};

const callsTo = (url: string): Call[] => calls.filter((call) => call.url === url);

const mount = (): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <RerouteWriteQuestion />
    </QueryClientProvider>,
  );
};

beforeEach(async () => {
  calls = [];
  useUi.setState({ pendingReroute: null });
  uninstall = installPrScope();
  stubFetch(refusedFirst());
  await ensureActing(fixtureRef);
});

afterEach(() => {
  settleRerouteAnswer(false);
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("the re-route question", () => {
  it("a write refused as rerouted asks once and posts after Post as", async () => {
    mount();
    const write = post(`${PR}/review/comments`, { body: "hi" });
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("Post as @octocat?")).toBeTruthy();
    expect(within(sheet).getByText("This tab was moved from @hubot.")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole("button", { name: "Post as @octocat" }));

    await expect(write).resolves.toEqual({ url: `${PR}/review/comments` });
    const puts = callsTo(`${PR}/acting`).filter((call) => call.method === "PUT");
    expect(puts.map((call) => call.body)).toEqual([{ userId: "u-octo" }]);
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
      expect(queryClient.getQueryData<PrActingPayload>(actingKey(fixtureRef))?.userId).toBe(
        "u-mona",
      ),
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
    const PR2 = "/api/pr/octo/purr/8";
    const ref2 = { ...fixtureRef, number: 8 };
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
          return Promise.resolve(json(200, rerouted, rerouted.revision));
        }
        if (url === `${PR}/acting` && call.method === "PUT") {
          return firstPut.then(() => json(200, { ...rerouted, notice: null }, rerouted.revision));
        }
        if (url === `${PR2}/acting` && call.method === "PUT") {
          return Promise.resolve(json(200, { ...rerouted, notice: null }, rerouted.revision));
        }
        if (refused.has(url)) return Promise.resolve(json(200, { url }, "rev-octo"));
        refused.add(url);
        return Promise.resolve(
          json(409, { error: "re-routed", code: "identity-rerouted" }, "rev-octo"),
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
    await waitFor(() => expect(useUi.getState().pendingReroute?.pr.number).toBe(8));

    // PR 7's late PUT resolves: it must NOT settle PR 8's open question.
    resolveFirstPut();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useUi.getState().pendingReroute?.pr.number).toBe(8);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(callsTo(`${PR2}/review/comments`)).toHaveLength(1);

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await expect(second).rejects.toBeInstanceOf(DiscardedResponseError);
  });
});
