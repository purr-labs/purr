import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PrActingPayload } from "@purr/api-types";

import { resetAccountRevisionForTests } from "../api.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { OpenAsChoices, TabIdentityNotice } from "./TabIdentityNotice.tsx";

const PR = "/api/pr/octo/purr/7";

const reroutedOneChoice: PrActingPayload = {
  userId: "u-octo",
  login: "octocat",
  revision: "rev-octo",
  notice: { kind: "rerouted", from: { userId: "u-hubot", login: "hubot" } },
  choices: [{ userId: "u-mona", login: "mona" }],
};

const reroutedTwoChoices: PrActingPayload = {
  ...reroutedOneChoice,
  choices: [
    { userId: "u-mona", login: "mona" },
    { userId: "u-work", login: "work-user" },
  ],
};

const json = (status: number, body: unknown, rev: string | null): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(rev === null ? {} : { "x-purr-account": rev }),
    },
  });

const seedActing = (payload: PrActingPayload): void => {
  queryClient.setQueryData(actingKey(fixtureRef), {
    ...payload,
    previousRevision: null,
  });
};

const notice = (openAsShown: boolean) => (
  <QueryClientProvider client={queryClient}>
    <TabIdentityNotice openAsShown={openAsShown} />
  </QueryClientProvider>
);

let uninstall: (() => void) | undefined;

beforeEach(() => {
  resetUi({ pr: fixtureRef, tabs: [fixtureRef] });
  queryClient.clear();
  uninstall = installPrScope();
});

afterEach(() => {
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("TabIdentityNotice and OpenAsChoices", () => {
  it("the re-route notice names the previous identity and offers Switch and Keep", () => {
    seedActing(reroutedOneChoice);
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    const status = screen.getByRole("status");
    expect(status.hasAttribute("data-tab-identity-notice")).toBe(true);
    expect(status.textContent).toContain("@hubot is no longer signed in to purr.");
    expect(status.textContent).toContain("This tab now acts as @octocat.");
    expect(within(status).getByRole("button", { name: "Keep @octocat" })).toBeTruthy();
    expect(within(status).getByRole("button", { name: "Switch to @mona" })).toBeTruthy();
  });

  it("Keep clears the re-route notice", async () => {
    const putBodies: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${PR}/acting` && method === "PUT") {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          putBodies.push({ url, method, body });
          const cleared: PrActingPayload = { ...reroutedOneChoice, notice: null };
          return Promise.resolve(json(200, cleared, cleared.revision));
        }
        return Promise.resolve(json(200, reroutedOneChoice, reroutedOneChoice.revision));
      }),
    );

    seedActing(reroutedOneChoice);
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    expect(document.querySelector("[data-tab-identity-notice]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep @octocat" }));

    await waitFor(() => {
      expect(putBodies).toEqual([
        { url: `${PR}/acting`, method: "PUT", body: { userId: "u-octo" } },
      ]);
    });
    await waitFor(() => {
      expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    });
    // Answering the notice does not swap its banner for the chip hint.
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
  });

  it("the chip hint is not shown while Open as is offered, nor after it", () => {
    const twoIdentities: PrActingPayload = {
      userId: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [{ userId: "u-hubot", login: "hubot" }],
    };
    seedActing(twoIdentities);
    const { rerender, unmount } = render(notice(true));
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    // The offer answered (the tab opens as another identity): still no hint.
    rerender(notice(false));
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    unmount();

    // Without the offer the same tab shows it.
    render(notice(false));
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).not.toBeNull();
  });

  it("a not-found PR offers to open it as another identity", async () => {
    const putBodies: Array<{ url: string; method: string; body: unknown }> = [];
    const notFoundActing: PrActingPayload = {
      userId: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [{ userId: "u-hubot", login: "hubot" }],
    };
    const switched: PrActingPayload = {
      userId: "u-hubot",
      login: "hubot",
      revision: "rev-hubot",
      notice: null,
      choices: [{ userId: "u-octo", login: "octocat" }],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${PR}/acting` && method === "PUT") {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          putBodies.push({ url, method, body });
          return Promise.resolve(json(200, switched, switched.revision));
        }
        return Promise.resolve(json(200, switched, switched.revision));
      }),
    );

    seedActing(notFoundActing);
    render(
      <QueryClientProvider client={queryClient}>
        <OpenAsChoices pr={fixtureRef} offer={true}>
          <button type="button">Try again</button>
        </OpenAsChoices>
      </QueryClientProvider>,
    );

    const openAs = screen.getByRole("button", { name: "Open as @hubot" });
    expect(openAs).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    fireEvent.click(openAs);
    await waitFor(() => {
      expect(putBodies).toEqual([
        { url: `${PR}/acting`, method: "PUT", body: { userId: "u-hubot" } },
      ]);
    });
  });

  it("offers a Switch menu when multiple choices exist on the re-route notice", async () => {
    const putBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url === `${PR}/acting` && (init?.method ?? "GET").toUpperCase() === "PUT") {
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          putBodies.push(body);
          const next: PrActingPayload = {
            userId: "u-work",
            login: "work-user",
            revision: "rev-work",
            notice: null,
            choices: [{ userId: "u-octo", login: "octocat" }],
          };
          return Promise.resolve(json(200, next, next.revision));
        }
        return Promise.resolve(json(200, reroutedTwoChoices, reroutedTwoChoices.revision));
      }),
    );

    seedActing(reroutedTwoChoices);
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Switch to" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "@mona" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "@work-user" }));

    await waitFor(() => {
      expect(putBodies).toEqual([{ userId: "u-work" }]);
    });
  });

  it("with one identity renders neither notice nor OpenAs buttons, and offer=false renders children alone", () => {
    const single: PrActingPayload = {
      userId: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      notice: { kind: "rerouted", from: { userId: "u-hubot", login: "hubot" } },
      choices: [],
    };
    seedActing(single);
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
        <OpenAsChoices pr={fixtureRef} offer={true}>
          <button type="button">Try again</button>
        </OpenAsChoices>
      </QueryClientProvider>,
    );
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(document.querySelector("[data-open-as]")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    seedActing(reroutedOneChoice);
    rerender(
      <QueryClientProvider client={queryClient}>
        <OpenAsChoices pr={fixtureRef} offer={false}>
          <button type="button">Try again</button>
        </OpenAsChoices>
      </QueryClientProvider>,
    );
    expect(document.querySelector("[data-open-as]")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
