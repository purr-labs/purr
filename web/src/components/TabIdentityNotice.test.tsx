import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PrActingPayload } from "@purr/api-types";

import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { prKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { fixtureRef, resetUi, testRef } from "../test/fixtures.tsx";
import { rememberScopeLabel, toastIfRememberRefused } from "./multiIdentityUi.tsx";
import * as tabIdentityNoticeExports from "./TabIdentityNotice.tsx";
import { OpenAsChoices, TabIdentityNotice } from "./TabIdentityNotice.tsx";

const PR = "/api/pr/L1";

const scopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/purr", label: "octo/purr" },
  owner: { key: "octo", label: "octo" },
};

configure({ asyncUtilTimeout: 5000 });

const movedOneChoice: PrActingPayload = {
  identityKey: "u-octo",
  login: "octocat",
  revision: "rev-octo",
  scopes,
  notice: { reason: "default", from: { identityKey: "u-hubot", login: "hubot" } },
  choices: [{ identityKey: "u-mona", login: "mona" }],
};

const movedTwoChoices: PrActingPayload = {
  ...movedOneChoice,
  choices: [
    { identityKey: "u-mona", login: "mona" },
    { identityKey: "u-work", login: "work-user" },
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

/** The notice banner's action row, by accessible name. */
const actionNames = (status: HTMLElement): string[] =>
  Array.from(
    status.querySelectorAll<HTMLElement>(
      `[data-tab-identity-notice] > div > button, [data-tab-identity-notice] > div > a`,
    ),
  ).map((el) => el.getAttribute("aria-label") ?? el.getAttribute("title") ?? el.textContent);

/** The error view's Open as row for `pr`, over a Reload button. */
const errorView = (pr: typeof fixtureRef) => (
  <QueryClientProvider client={queryClient}>
    <OpenAsChoices pr={pr} offer={true}>
      <button type="button">Reload</button>
    </OpenAsChoices>
  </QueryClientProvider>
);

/** The error view's keychain refusal caption. */
const refusalCaption = (): string | null | undefined =>
  document.querySelector("[data-open-as-keychain-refused]")?.textContent;

let uninstall: (() => void) | undefined;

beforeEach(() => {
  resetUi({ pr: fixtureRef, tabs: [fixtureRef] });
  queryClient.clear();
  resetAccountRevisionForTests();
  uninstall = installPrScope();
});

afterEach(() => {
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

describe("TabIdentityNotice and OpenAsChoices", () => {
  it("keeps multi-identity helpers out of TabIdentityNotice.tsx exports", () => {
    expect(Object.keys(tabIdentityNoticeExports).toSorted()).toEqual([
      "OpenAsChoices",
      "TabIdentityNotice",
      "offersOpenAs",
    ]);
    expect(rememberScopeLabel(scopes, "repo")).toBe("octo/purr");
    expect(rememberScopeLabel(scopes, "owner")).toBe("everything under octo");

    useUi.setState({ toast: null });
    toastIfRememberRefused({ ...movedOneChoice, rememberRefused: true }, "owner");
    expect(useUi.getState().toast?.message).toBe(
      "Couldn't remember @octocat for everything under octo. Only this tab acts as @octocat.",
    );
  });

  it("the re-route notice names the previous identity and offers Switch and Keep", async () => {
    seedActing(movedOneChoice);
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    const status = await screen.findByRole("status");
    expect(status.hasAttribute("data-tab-identity-notice")).toBe(true);
    expect(status.textContent).toContain("@hubot is no longer signed in to purr.");
    expect(status.textContent).toContain("This tab now acts as @octocat.");
    expect(within(status).getByRole("button", { name: "Keep @octocat" })).toBeTruthy();
    expect(within(status).getByRole("button", { name: "Switch to @mona" })).toBeTruthy();
  });

  it("a guess notice (from: null) renders This tab acts as @login with Keep, Always use and Switch", async () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "default", from: null },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TabIdentityNotice openAsShown={false} />
      </QueryClientProvider>,
    );

    const status = await screen.findByRole("status");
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

    const keep = await screen.findByRole("button", { name: "Keep @octocat" });
    expect(document.querySelector("[data-tab-identity-notice]")).not.toBeNull();
    fireEvent.click(keep);

    await waitFor(() => {
      expect(putBodies).toEqual([
        { url: `${PR}/acting`, method: "PUT", body: { identityKey: "u-octo" } },
      ]);
    });
    await waitFor(() => {
      expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    });
    // Answering the notice does not swap its banner for the chip hint.
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
  });

  it("the chip hint is not shown while Open as is offered, nor after it", async () => {
    const twoIdentities: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      scopes,
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
    };
    seedActing(twoIdentities);
    const { rerender, unmount } = render(notice(true));
    await act(async () => {
      await import("./multiIdentityUi.tsx");
    });
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    // The offer answered (the tab opens as another identity): still no hint.
    rerender(notice(false));
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    unmount();

    // Without the offer the same tab shows it.
    render(notice(false));
    await waitFor(() => {
      expect(document.querySelector('[data-discovery-hint="tab-identity"]')).not.toBeNull();
    });
  });

  it("a not-found PR offers to open it as another identity", async () => {
    const putBodies: Array<{ url: string; method: string; body: unknown }> = [];
    const notFoundActing: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      scopes,
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
    };
    const switched: PrActingPayload = {
      identityKey: "u-hubot",
      login: "hubot",
      revision: "rev-hubot",
      scopes,
      notice: null,
      choices: [{ identityKey: "u-octo", login: "octocat" }],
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

    const openAs = await screen.findByRole("button", { name: "Open as @hubot" });
    expect(openAs).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

    fireEvent.click(openAs);
    await waitFor(() => {
      expect(putBodies).toEqual([
        { url: `${PR}/acting`, method: "PUT", body: { identityKey: "u-hubot" } },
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
            identityKey: "u-work",
            login: "work-user",
            revision: "rev-work",
            scopes,
            notice: null,
            choices: [{ identityKey: "u-octo", login: "octocat" }],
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

    fireEvent.click(await screen.findByRole("button", { name: "Switch to" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "@mona" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "@work-user" }));

    await waitFor(() => {
      expect(putBodies).toEqual([{ identityKey: "u-work" }]);
    });
  });

  it("with one identity renders neither notice nor OpenAs buttons, and offer=false renders children alone", () => {
    const single: PrActingPayload = {
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      scopes,
      notice: { reason: "default", from: { identityKey: "u-hubot", login: "hubot" } },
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

    fireEvent.click(await screen.findByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    const repoItem = within(menu).getByRole("menuitem", { name: "for purr" });
    expect(repoItem.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");
    fireEvent.click(repoItem);

    await waitFor(() => expect(puts).toEqual([{ identityKey: "u-octo", remember: "repo" }]));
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
  ] as const)("the %s notice (moved from %s) says why", async (reason, from, text) => {
    seedActing({
      ...movedOneChoice,
      notice: { reason, from: from === null ? null : { identityKey: `u-${from}`, login: from } },
      remembered: { scope: "owner", identityKey: "u-octo", login: "octocat" },
    });
    render(notice(false));
    const status = await screen.findByRole("status");
    expect(status.firstElementChild?.textContent).toBe(text);
  });

  it("hides Always use when notice.reason is remembered", async () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "remembered", from: { identityKey: "u-hubot", login: "hubot" } },
      remembered: { scope: "repo", identityKey: "u-octo", login: "octocat" },
    });
    render(notice(false));
    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: /^Always use/ })).toBeNull();
    expect(document.querySelector("[data-identity-always]")).toBeNull();
  });

  it("Always use does not offer the scope that already remembers the tab's identity", async () => {
    seedActing({
      ...movedOneChoice,
      notice: { reason: "involved", from: { identityKey: "u-hubot", login: "hubot" } },
      remembered: { scope: "repo", identityKey: "u-octo", login: "octocat" },
    });
    render(notice(false));
    fireEvent.click(await screen.findByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: "for purr" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "for everything under octo" })).toBeTruthy();
  });

  it("truncates long logins in button labels at 16ch with full @login in title/aria-label while keeping the sentence full", async () => {
    const longLogin = "the-octocat-has-a-remarkably-long-login";
    seedActing({
      ...movedOneChoice,
      login: longLogin,
      notice: { reason: "default", from: null },
      remembered: null,
    });
    render(notice(false));

    const status = await screen.findByRole("status");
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

  it("a guess notice names the identity and its reason", async () => {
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

      const status = await screen.findByRole("status");
      expect(status.hasAttribute("data-tab-identity-notice")).toBe(true);
      expect(status.firstElementChild?.textContent).toBe(expected);
      expect(status.textContent).not.toContain("no longer signed in");
      expect(within(status).getByRole("button", { name: "Keep @octocat" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Switch to @mona" })).toBeTruthy();
    }
  });

  describe("needs-authorizing candidates (PR 4c)", () => {
    const OCTO_SSO = "https://github.com/orgs/octo/sso";
    /** A guess whose other candidate @mona needs SAML authorization for the PR's owner. */
    const monaNeeds: PrActingPayload = {
      ...movedOneChoice,
      notice: { reason: "default", from: null },
      remembered: null,
      needsAuthorising: [{ identityKey: "u-mona", login: "mona", org: "octo", url: OCTO_SSO }],
    };
    const monaCleared: PrActingPayload = { ...monaNeeds, needsAuthorising: [] };

    /** Answers reach-refresh with `refresh` and every acting GET with the next of `answers`. */
    const stubCheck = (
      refresh: () => Response,
      answers: PrActingPayload[],
    ): Array<{ url: string; method: string; body: unknown }> => {
      const calls: Array<{ url: string; method: string; body: unknown }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
          calls.push({ url, method, body });
          if (url === "/api/hosts/github.com/auth/identities/reach-refresh")
            return Promise.resolve(refresh());
          if (url === `${PR}/acting` && method === "GET") {
            const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
            return Promise.resolve(json(200, answer, answer.revision));
          }
          return Promise.resolve(json(404, { error: "not found" }, null));
        }),
      );
      return calls;
    };

    it("TabIdentityNotice renders Authorize and Check again when another candidate needs SAML authorization", async () => {
      seedActing(monaNeeds);
      render(notice(false));

      const status = await screen.findByRole("status");
      expect(status.firstElementChild?.textContent).toBe(
        "This tab acts as @octocat. None of your signed-in identities is involved in this PR. @mona needs single sign-on authorization for octo.",
      );
      const authorize = within(status).getByRole("link", { name: "Authorize @mona" });
      expect(authorize.getAttribute("href")).toBe(OCTO_SSO);
      expect(authorize.getAttribute("target")).toBe("_blank");
      expect(authorize.getAttribute("rel")).toBe("noreferrer");
      // Always use is hidden while a candidate needs authorizing; Authorize and
      // Check again come last, adjacent.
      expect(within(status).queryByRole("button", { name: "Always use" })).toBeNull();
      expect(actionNames(status)).toEqual([
        "Keep @octocat",
        "Switch to @mona",
        "Authorize @mona for octo on GitHub",
        "Check again",
      ]);

      // Without the entry the 4b row is back, Always use included.
      seedActing(monaCleared);
      await waitFor(() =>
        expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy(),
      );
      expect(within(status).queryByRole("link", { name: /^Authorize/ })).toBeNull();
      expect(within(status).queryByRole("button", { name: "Check again" })).toBeNull();
    });

    it("a URL-less entry offers Check again without an Authorize link; several candidates read Check @x", async () => {
      seedActing({
        ...monaNeeds,
        choices: [
          { identityKey: "u-mona", login: "mona" },
          { identityKey: "u-work", login: "work-user" },
        ],
        needsAuthorising: [
          { identityKey: "u-mona", login: "mona", org: "octo", url: null },
          { identityKey: "u-work", login: "work-user", org: "octo", url: OCTO_SSO },
        ],
      });
      render(notice(false));

      const status = await screen.findByRole("status");
      expect(within(status).queryByRole("link", { name: "Authorize @mona" })).toBeNull();
      expect(within(status).getByRole("link", { name: "Authorize @work-user" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Check @mona" })).toBeTruthy();
      expect(within(status).getByRole("button", { name: "Check @work-user" })).toBeTruthy();
      expect(within(status).queryByRole("button", { name: "Check again" })).toBeNull();
    });

    it("Check again posts reach-refresh, re-reads acting, and a candidate still listed says so in a toast, not in the banner", async () => {
      useUi.setState({ toast: null });
      // The refresh's own payload is not adopted: the acting re-read decides.
      const calls = stubCheck(
        () => json(200, { state: "signed-in", identities: [] }, null),
        [monaNeeds],
      );
      seedActing(monaNeeds);
      render(notice(false));
      const status = await screen.findByRole("status");
      const before = status.textContent;

      fireEvent.click(within(status).getByRole("button", { name: "Check again" }));

      await waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("@mona still needs authorization for octo."),
      );
      expect(
        calls.filter((call) => call.method === "POST").map(({ url, body }) => ({ url, body })),
      ).toEqual([
        {
          url: "/api/hosts/github.com/auth/identities/reach-refresh",
          body: { identityKey: "u-mona" },
        },
      ]);
      expect(calls.some((call) => call.url === `${PR}/acting` && call.method === "GET")).toBe(true);
      // No inline caption or error line: the banner keeps its text (and height).
      expect(status.textContent).toBe(before);
      expect(within(status).queryByRole("alert")).toBeNull();
      expect(within(status).getByRole("button", { name: "Check again" })).toBeTruthy();
    });

    it("a check that clears the entry takes Authorize away and says nothing", async () => {
      useUi.setState({ toast: null });
      stubCheck(() => json(200, { state: "signed-in", identities: [] }, null), [monaCleared]);
      seedActing(monaNeeds);
      render(notice(false));
      const status = await screen.findByRole("status");

      fireEvent.click(within(status).getByRole("button", { name: "Check again" }));

      await waitFor(() =>
        expect(within(status).queryByRole("link", { name: "Authorize @mona" })).toBeNull(),
      );
      expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy();
      expect(status.textContent).not.toContain("needs single sign-on authorization");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(useUi.getState().toast).toBeNull();
    });

    it("a failed check says so in a toast, not in the banner", async () => {
      useUi.setState({ toast: null });
      stubCheck(() => json(500, { error: "GitHub is down" }, null), [monaNeeds]);
      seedActing(monaNeeds);
      render(notice(false));
      const status = await screen.findByRole("status");
      const before = status.textContent;

      fireEvent.click(within(status).getByRole("button", { name: "Check again" }));

      await waitFor(() =>
        expect(useUi.getState().toast?.message).toMatch(/^Couldn't check again: /),
      );
      expect(useUi.getState().toast?.message).toContain("GitHub is down");
      expect(status.textContent).toBe(before);
      expect(within(status).queryByRole("alert")).toBeNull();
    });
  });

  describe("a pinned identity the keychain refused (PR 4c-2a)", () => {
    const REFUSED =
      "The system keychain didn't let purr open the saved GitHub sign-in for @hubot. Unlock it and choose Try again.";
    const REFUSED_AGAIN =
      "The system keychain refused again, so purr still can't open the saved GitHub sign-in for @hubot. Unlock it and choose Try again.";
    const refused: PrActingPayload = {
      identityKey: "u-hubot",
      login: "hubot",
      revision: "rev-hubot-out",
      scopes,
      notice: null,
      choices: [{ identityKey: "u-octo", login: "octocat" }],
      keychainRefused: REFUSED,
    };
    const ROW = "[data-tab-identity-keychain]";

    /** Answers keychain-retry with `retry` and every acting GET with `answer`. */
    const stubRetry = (
      retry: () => Response,
      answer: PrActingPayload,
    ): Array<{ url: string; method: string }> => {
      const calls: Array<{ url: string; method: string }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          calls.push({ url, method });
          if (url === "/api/hosts/github.com/auth/keychain-retry") return Promise.resolve(retry());
          if (url === `${PR}/acting` && method === "GET") {
            return Promise.resolve(json(200, answer, answer.revision));
          }
          return Promise.resolve(json(404, { error: "not found" }, null));
        }),
      );
      return calls;
    };
    const signedIn = (): Response => json(200, { state: "signed-in", identities: [] }, null);

    it("NoticeBanner shows the refusal with Try again in place of the chip hint", async () => {
      seedActing(refused);
      render(notice(false));

      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });
      expect(row.getAttribute("role")).toBe("status");
      expect(row.firstElementChild?.textContent).toBe(REFUSED);
      expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
      // In place of the chip hint, which this mount then never shows.
      expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
      expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    });

    it("with no other identity to choose, the banner and the error view still offer Try again", async () => {
      seedActing({ ...refused, choices: [] });
      render(notice(false));
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });
      expect(within(row).getByRole("button", { name: "Try again" })).toBeTruthy();
      render(errorView(fixtureRef));
      await waitFor(() => expect(refusalCaption()).toBe(REFUSED));
      const actions = document.querySelector<HTMLElement>("[data-open-as]")!;
      expect(Array.from(actions.children).map((el) => el.textContent)).toEqual(["Try again"]);
    });

    it("the refusal row sits above the notice", async () => {
      seedActing({ ...refused, notice: { reason: "default", from: null } });
      render(notice(false));
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });
      expect(row.nextElementSibling?.hasAttribute("data-tab-identity-notice")).toBe(true);
    });

    it("the error view offering Open as shows the refusal itself, so the banner holds it back", async () => {
      seedActing(refused);
      render(notice(true));
      await act(async () => {
        await import("./multiIdentityUi.tsx");
      });
      expect(document.querySelector(ROW)).toBeNull();
      expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    });

    it("a refused-again retry makes an acting request and toasts the re-read keychainRefused text without changing the banner height", async () => {
      useUi.setState({ toast: null });
      const calls = stubRetry(signedIn, { ...refused, keychainRefused: REFUSED_AGAIN });
      seedActing(refused);
      render(notice(false));
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });
      const before = row.textContent;

      fireEvent.click(within(row).getByRole("button", { name: "Try again" }));

      await waitFor(() => expect(useUi.getState().toast?.message).toBe(REFUSED_AGAIN));
      expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual([
        "/api/hosts/github.com/auth/keychain-retry",
      ]);
      expect(calls.some((call) => call.url === `${PR}/acting` && call.method === "GET")).toBe(true);
      // The banner keeps its text (and so its height): the toast says it.
      expect(document.querySelectorAll(ROW)).toHaveLength(1);
      expect(row.textContent).toBe(before);
      expect(within(row).queryByRole("alert")).toBeNull();
      await waitFor(() =>
        expect(
          within(row).getByRole("button", { name: "Try again" }).hasAttribute("disabled"),
        ).toBe(false),
      );
    });

    it("a successful retry does not toast", async () => {
      useUi.setState({ toast: null });
      const revived: PrActingPayload = {
        ...refused,
        revision: "rev-hubot-in",
        keychainRefused: undefined,
      };
      const calls = stubRetry(signedIn, revived);
      seedActing(refused);
      render(notice(false));
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });

      fireEvent.click(within(row).getByRole("button", { name: "Try again" }));

      await waitFor(() => expect(document.querySelector(ROW)).toBeNull());
      expect(calls.some((call) => call.url === `${PR}/acting` && call.method === "GET")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(useUi.getState().toast).toBeNull();
      // Answering the refusal never swaps the banner for the chip hint.
      expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    });

    it("a retry that fails to post toasts the failure once and leaves the banner as it was", async () => {
      useUi.setState({ toast: null });
      const calls = stubRetry(
        () => json(500, { error: "keychain service crashed" }, null),
        refused,
      );
      seedActing(refused);
      render(notice(false));
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(ROW);
        expect(found).not.toBeNull();
        return found!;
      });
      const before = row.textContent;

      fireEvent.click(within(row).getByRole("button", { name: "Try again" }));

      await waitFor(() =>
        expect(useUi.getState().toast?.message).toContain("keychain service crashed"),
      );
      await waitFor(() =>
        expect(
          within(row).getByRole("button", { name: "Try again" }).hasAttribute("disabled"),
        ).toBe(false),
      );
      // Not also the cached refusal text: a retry that was not answered re-reads nothing.
      const posted = calls.findIndex((call) => call.method === "POST");
      expect(
        calls.slice(posted).some((call) => call.url === `${PR}/acting` && call.method === "GET"),
      ).toBe(false);
      expect(useUi.getState().toast?.message).toContain("keychain service crashed");
      expect(row.textContent).toBe(before);
    });

    it("the identity-signed-out error view with keychainRefused shows the warning, Try again first, then Open as @octocat", async () => {
      seedActing(refused);
      render(
        <QueryClientProvider client={queryClient}>
          <OpenAsChoices pr={fixtureRef} offer={true}>
            <button type="button">Reload</button>
          </OpenAsChoices>
        </QueryClientProvider>,
      );
      const row = await waitFor(() => {
        const found = document.querySelector<HTMLElement>("[data-open-as]");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(document.querySelector("[data-open-as-keychain-refused]")?.textContent).toBe(REFUSED);
      expect(
        Array.from(row.children).map((el) => [
          el.getAttribute("title") ?? el.textContent,
          el.getAttribute("data-variant"),
        ]),
      ).toEqual([
        ["Try again", "primary"],
        ["Open as @octocat", "default"],
      ]);
    });

    it("the error view of another PR names its own refused identity, not the copy the previous PR showed", async () => {
      const REFUSED_MONA = REFUSED.replace("@hubot", "@mona");
      const other = testRef(8);
      seedActing(refused);
      queryClient.setQueryData(actingKey(other), {
        ...refused,
        identityKey: "u-mona",
        login: "mona",
        keychainRefused: REFUSED_MONA,
        previousRevision: null,
      });
      const { rerender } = render(errorView(fixtureRef));
      await waitFor(() => expect(refusalCaption()).toBe(REFUSED));

      rerender(errorView(other));

      await waitFor(() => expect(refusalCaption()).toBe(REFUSED_MONA));
    });

    it("a refused-again retry in the error view toasts and keeps its caption (Try again stays put)", async () => {
      useUi.setState({ toast: null });
      stubRetry(signedIn, { ...refused, keychainRefused: REFUSED_AGAIN });
      seedActing(refused);
      render(
        <QueryClientProvider client={queryClient}>
          <OpenAsChoices pr={fixtureRef} offer={true}>
            <button type="button">Reload</button>
          </OpenAsChoices>
        </QueryClientProvider>,
      );
      const tryAgain = await screen.findByRole("button", { name: "Try again" });

      fireEvent.click(tryAgain);

      await waitFor(() => expect(useUi.getState().toast?.message).toBe(REFUSED_AGAIN));
      expect(document.querySelector("[data-open-as-keychain-refused]")?.textContent).toBe(REFUSED);
    });
  });

  it("TabIdentityNotice renders repo-involvement", async () => {
    seedActing({ ...movedOneChoice, notice: { reason: "repo-involvement", from: null } });
    render(notice(false));
    const status = await screen.findByRole("status");
    expect(status.firstElementChild?.textContent).toBe(
      "This tab acts as @octocat, which has worked in octo/purr before.",
    );
    expect(within(status).getByRole("button", { name: "Always use" })).toBeTruthy();
  });

  it("Open as keeps a login of up to 16 characters as plain text and truncates a longer one", async () => {
    const sixteen = "abcdefghijklmnop";
    const seventeen = "abcdefghijklmnopq";
    seedActing({
      identityKey: "u-octo",
      login: "octocat",
      revision: "rev-octo",
      scopes,
      notice: null,
      choices: [
        { identityKey: "u-16", login: sixteen },
        { identityKey: "u-17", login: seventeen },
      ],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <OpenAsChoices pr={fixtureRef} offer={true}>
          <button type="button">Try again</button>
        </OpenAsChoices>
      </QueryClientProvider>,
    );
    const plain = await screen.findByRole("button", { name: `Open as @${sixteen}` });
    expect(plain.getAttribute("title")).toBe(`Open as @${sixteen}`);
    expect(plain.querySelector("[data-identity-label-login]")).toBeNull();
    const cut = screen.getByRole("button", { name: `Open as @${seventeen}` });
    expect(cut.getAttribute("title")).toBe(`Open as @${seventeen}`);
    expect(cut.querySelector("[data-identity-label-login]")?.textContent).toBe(`@${seventeen}`);
  });

  it("Always use for this repo remembers and clears the notice", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-octo", login: "octocat" };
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

    await screen.findByRole("status");
    expect(document.querySelector("[data-tab-identity-notice]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Always use" }));
    const menu = await screen.findByRole("menu");
    const repoItem = within(menu).getByRole("menuitem", { name: "for purr" });
    expect(repoItem.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");
    expect(within(menu).getByRole("menuitem", { name: "for everything under octo" })).toBeTruthy();
    fireEvent.click(repoItem);

    await waitFor(() => expect(puts).toEqual([{ identityKey: "u-octo", remember: "repo" }]));
    await waitFor(() => expect(document.querySelector("[data-tab-identity-notice]")).toBeNull());
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    expect(queryClient.getQueryData<PrActingPayload>(actingKey(fixtureRef))?.remembered).toEqual(
      remembered,
    );
    expect(useUi.getState().tabActing[prKey(fixtureRef)]).toBe("u-octo");
    expect(useUi.getState().toast).toBeNull();
  });
});
