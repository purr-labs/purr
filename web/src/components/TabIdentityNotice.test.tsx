import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PrActingPayload } from "@purr/api-types";

import { resetAccountRevisionForTests } from "../api.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { OpenAsChoices, TabIdentityNotice } from "./TabIdentityNotice.tsx";

const PR = "/api/pr/octo/purr/7";

const movedOneChoice: PrActingPayload = {
  userId: "u-octo",
  login: "octocat",
  revision: "rev-octo",
  notice: { reason: "default", from: { userId: "u-hubot", login: "hubot" } },
  choices: [{ userId: "u-mona", login: "mona" }],
};

const movedTwoChoices: PrActingPayload = {
  ...movedOneChoice,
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
    seedActing(movedOneChoice);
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

  it("a guess notice (from: null) renders This tab acts as @login with Keep, Always use and Switch", () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "default", from: null },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    const status = screen.getByRole("status");
    expect(status.hasAttribute("data-tab-identity-notice")).toBe(true);
    expect(status.textContent).toContain("This tab acts as @octocat.");
    expect(status.textContent).not.toContain("no longer signed in");
    expect(within(status).getByRole("button", { name: "Keep @octocat" })).toBeTruthy();
    expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy();
    expect(within(status).queryByRole("button", { name: /Always use @/ })).toBeNull();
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
          const cleared: PrActingPayload = { ...movedOneChoice, notice: null };
          return Promise.resolve(json(200, cleared, cleared.revision));
        }
        return Promise.resolve(json(200, movedOneChoice, movedOneChoice.revision));
      }),
    );

    seedActing(movedOneChoice);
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
        return Promise.resolve(json(200, movedTwoChoices, movedTwoChoices.revision));
      }),
    );

    seedActing(movedTwoChoices);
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
      notice: { reason: "default", from: { userId: "u-hubot", login: "hubot" } },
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

    seedActing(movedOneChoice);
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

  it("Always use for a scope the server could not remember lands and says so in a toast", async () => {
    const puts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${PR}/acting` && method === "PUT") {
          puts.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          const kept: PrActingPayload = {
            ...movedOneChoice,
            notice: null,
            remembered: null,
            rememberRefused: true,
          };
          return Promise.resolve(json(200, kept, kept.revision));
        }
        return Promise.resolve(json(200, movedOneChoice, movedOneChoice.revision));
      }),
    );
    seedActing({ ...movedOneChoice, notice: { reason: "default", from: null }, remembered: null });
    render(notice(false));

    fireEvent.click(screen.getByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    const repoItem = within(menu).getByRole("menuitem", { name: "for purr" });
    expect(repoItem.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");
    fireEvent.click(repoItem);

    await waitFor(() => expect(puts).toEqual([{ userId: "u-octo", remember: "repo" }]));
    await waitFor(() =>
      expect(useUi.getState().toast?.message).toBe(
        "Couldn't remember @octocat for octo/purr. Only this tab acts as @octocat.",
      ),
    );
    await waitFor(() => expect(document.querySelector("[data-tab-identity-notice]")).toBeNull());
  });

  it.each([
    [
      "default",
      null,
      "This tab acts as @octocat. None of your signed-in identities is involved in this PR.",
    ],
    [
      "default",
      "hubot",
      "@hubot is no longer signed in to purr. This tab now acts as @octocat. None of your signed-in identities is involved in this PR.",
    ],
    [
      "tied",
      null,
      "This tab acts as @octocat. Another of your identities is just as involved in this PR.",
    ],
    [
      "tied",
      "hubot",
      "@hubot is no longer signed in to purr. This tab now acts as @octocat. Another of your identities is just as involved in this PR.",
    ],
    ["write-access", null, "This tab acts as @octocat, which can write to octo/purr."],
    [
      "reach",
      null,
      "This tab acts as @octocat, the only identity purr could confirm can see this PR.",
    ],
    [
      "unchecked",
      null,
      "This tab acts as @octocat. purr couldn't check which identity fits this PR.",
    ],
    [
      "involved",
      "hubot",
      "@hubot is no longer signed in to purr. This tab now acts as @octocat, which is involved in this PR.",
    ],
    [
      "remembered",
      "hubot",
      "@hubot is no longer signed in to purr. This tab now acts as @octocat, remembered for everything under octo.",
    ],
  ] as const)("the %s notice (moved from %s) says why", (reason, from, text) => {
    seedActing({
      ...movedOneChoice,
      notice: { reason, from: from === null ? null : { userId: `u-${from}`, login: from } },
      remembered: { scope: "owner", userId: "u-octo", login: "octocat" },
    });
    render(notice(false));
    expect(screen.getByRole("status").firstElementChild?.textContent).toBe(text);
  });

  it("hides Always use when notice.reason is remembered", () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "remembered", from: { userId: "u-hubot", login: "hubot" } },
      remembered: { scope: "repo", userId: "u-octo", login: "octocat" },
    });
    render(notice(false));
    expect(screen.queryByRole("button", { name: /^Always use/ })).toBeNull();
    expect(document.querySelector("[data-identity-always]")).toBeNull();
  });

  it("Always use does not offer the scope that already remembers the tab's identity", async () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "involved", from: { userId: "u-hubot", login: "hubot" } },
      remembered: { scope: "repo", userId: "u-octo", login: "octocat" },
    });
    render(notice(false));
    fireEvent.click(screen.getByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "for purr" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "for everything under octo" })).toBeTruthy();
  });

  it("truncates long logins in button labels at 16ch with full @login in title/aria-label while keeping the sentence full", () => {
    const longLogin = "the-octocat-has-a-remarkably-long-login";
    seedActing({
      ...movedOneChoice,
      login: longLogin,
      notice: { reason: "default", from: null },
      remembered: null,
    });
    render(notice(false));

    const status = screen.getByRole("status");
    const sentence = status.firstElementChild!;
    expect(sentence.textContent).toBe(
      `This tab acts as @${longLogin}. None of your signed-in identities is involved in this PR.`,
    );
    expect(sentence.querySelector("[data-identity-label-login]")).toBeNull();

    const keep = within(status).getByRole("button", { name: `Keep @${longLogin}` });
    expect(keep.getAttribute("title")).toBe(`Keep @${longLogin}`);
    expect(keep.getAttribute("aria-label")).toBe(`Keep @${longLogin}`);
    expect(keep.querySelector("[data-identity-label-login]")?.textContent).toBe(`@${longLogin}`);
  });

  it("a guess notice names the identity and its reason", () => {
    const cases = [
      [
        "default",
        "This tab acts as @octocat. None of your signed-in identities is involved in this PR.",
      ],
      [
        "tied",
        "This tab acts as @octocat. Another of your identities is just as involved in this PR.",
      ],
      ["write-access", "This tab acts as @octocat, which can write to octo/purr."],
      ["reach", "This tab acts as @octocat, the only identity purr could confirm can see this PR."],
      ["unchecked", "This tab acts as @octocat. purr couldn't check which identity fits this PR."],
    ] as const;

    const { rerender } = render(notice(false));
    for (const [reason, expected] of cases) {
      seedActing({
        ...movedOneChoice,
        notice: { reason, from: null },
        remembered: null,
      });
      rerender(notice(false));

      const status = screen.getByRole("status");
      expect(status.hasAttribute("data-tab-identity-notice")).toBe(true);
      expect(status.firstElementChild?.textContent).toBe(expected);
      expect(status.textContent).not.toContain("no longer signed in");
      expect(within(status).getByRole("button", { name: "Keep @octocat" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Switch to @mona" })).toBeTruthy();
    }
  });

  it("Always use for this repo remembers and clears the notice", async () => {
    const remembered = { scope: "repo" as const, userId: "u-octo", login: "octocat" };
    const puts: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${PR}/acting` && method === "PUT") {
          puts.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          const answered: PrActingPayload = {
            ...movedOneChoice,
            notice: null,
            remembered,
          };
          return Promise.resolve(json(200, answered, answered.revision));
        }
        return Promise.resolve(json(200, movedOneChoice, movedOneChoice.revision));
      }),
    );

    seedActing({ ...movedOneChoice, notice: { reason: "default", from: null }, remembered: null });
    render(notice(false));

    expect(document.querySelector("[data-tab-identity-notice]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    const repoItem = within(menu).getByRole("menuitem", { name: "for purr" });
    expect(repoItem.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");
    expect(within(menu).getByRole("menuitem", { name: "for everything under octo" })).toBeTruthy();
    fireEvent.click(repoItem);

    await waitFor(() => expect(puts).toEqual([{ userId: "u-octo", remember: "repo" }]));
    await waitFor(() => expect(document.querySelector("[data-tab-identity-notice]")).toBeNull());
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(fixtureRef))?.remembered).toEqual(
      remembered,
    );
    expect(useUi.getState().tabActing[prKey(fixtureRef)]).toBe("u-octo");
    expect(useUi.getState().toast).toBeNull();
  });
});
