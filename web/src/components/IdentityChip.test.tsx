import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { prApiPath, type PrActingPayload } from "@purr/api-types";

import {
  dequeueFromMergeQueue,
  disableAutoMerge,
  enableAutoMerge,
  updateBranch,
  uploadAttachment,
} from "../actions.ts";
import { OfflineError, resetAccountRevisionForTests } from "../api.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { actingKey, installPrScope } from "../queries/acting.ts";
import { authKey, prKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { setIdentityMenuOpenFor, useUi } from "../store.ts";
import { makeAuth, resetUi, testRef } from "../test/fixtures.tsx";
import { IdentityChip } from "./IdentityChip.tsx";
import { IdentityWriteQuestion } from "./IdentityWriteQuestion.tsx";
import { OpenAsChoices, TabIdentityNotice } from "./TabIdentityNotice.tsx";

// PR scoping reads a provider-named locator (one holding a colon) from the path.
const ref = testRef(7, { locator: "test:L7" });
const PR = prApiPath(ref);

const scopes: PrActingPayload["scopes"] = {
  repo: { key: "octo/purr", label: "octo/purr" },
  owner: { key: "octo", label: "octo" },
};

configure({ asyncUtilTimeout: 5000 });

const twoIdentities: PrActingPayload = {
  identityKey: "u-hubot",
  scopes,
  login: "hubot",
  revision: "rev-hubot",
  notice: null,
  choices: [{ identityKey: "u-octo", login: "octocat" }],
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
  queryClient.setQueryData(actingKey(ref), {
    ...payload,
    previousRevision: null,
  });
};

const renderChip = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <IdentityChip pr={ref} />
    </QueryClientProvider>,
  );

const chip = () => screen.getByRole("button", { name: "This tab acts as @hubot" });
const findChip = () => screen.findByRole("button", { name: "This tab acts as @hubot" });

let uninstall: (() => void) | undefined;

beforeEach(() => {
  resetUi({ pr: ref, tabs: [ref], identityMenuOpenFor: null });
  resetDismissStackForTests();
  queryClient.clear();
  uninstall = installPrScope();
});

afterEach(() => {
  uninstall?.();
  queryClient.clear();
  vi.unstubAllGlobals();
  resetAccountRevisionForTests();
});

const identity = (identityKey: string, login: string) => ({
  identityKey,
  login,
  source: "token" as const,
  status: "available" as const,
  confirmed: true,
});

describe("IdentityChip", () => {
  it("shows the tone dot between the mark and the login; the tone follows the auth answer's order", async () => {
    seedActing(twoIdentities);
    queryClient.setQueryData(
      authKey(),
      makeAuth({ identities: [identity("u-octo", "octocat"), identity("u-hubot", "hubot")] }),
    );
    const { container, unmount } = renderChip();
    const trigger = await findChip();
    const parts = [
      ...trigger.querySelectorAll(
        "[data-provider-mark], [data-identity-dot], [data-identity-login]",
      ),
    ];
    expect(
      parts.map((part) =>
        part.tagName.toLowerCase() === "svg"
          ? "mark"
          : part.hasAttribute("data-identity-dot")
            ? "dot"
            : "login",
      ),
    ).toEqual(["mark", "dot", "login"]);
    expect(container.querySelector("[data-identity-dot]")?.getAttribute("data-identity-dot")).toBe(
      "teal",
    );
    unmount();

    queryClient.setQueryData(
      authKey(),
      makeAuth({ identities: [identity("u-hubot", "hubot"), identity("u-octo", "octocat")] }),
    );
    const second = renderChip();
    await findChip();
    expect(
      second.container.querySelector("[data-identity-dot]")?.getAttribute("data-identity-dot"),
    ).toBe("purple");
  });

  it("with two identities the chip names the tab's identity", async () => {
    seedActing(twoIdentities);
    const { container } = renderChip();

    const trigger = await findChip();
    expect(trigger.hasAttribute("data-identity-chip")).toBe(true);
    expect(trigger.querySelector("[data-identity-login]")?.textContent).toBe("hubot");
    expect(container.querySelector("[data-identity-sep]")).not.toBeNull();

    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(trigger);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(screen.getByRole("tooltip").textContent).toBe("This tab acts as @hubot");
      fireEvent.mouseLeave(trigger);
    } finally {
      vi.useRealTimers();
    }
  });

  it("choosing another identity in the chip menu switches this tab", async () => {
    const switched: PrActingPayload = {
      identityKey: "u-octo",
      scopes,
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [{ identityKey: "u-hubot", login: "hubot" }],
    };
    const putBodies: Array<{ url: string; method: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        if (url === `${PR}/acting` && method === "PUT") {
          putBodies.push({
            url,
            method,
            body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
          });
          return Promise.resolve(json(200, switched, switched.revision));
        }
        return Promise.resolve(json(200, switched, switched.revision));
      }),
    );

    seedActing(twoIdentities);
    renderChip();

    const trigger = await findChip();
    fireEvent.click(trigger);

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("This tab acts as")).toBeTruthy();
    const hubotItem = within(menu).getByRole("menuitemradio", { name: "@hubot" });
    const octoItem = within(menu).getByRole("menuitemradio", { name: "@octocat" });
    expect(hubotItem.getAttribute("aria-checked")).toBe("true");
    expect(octoItem.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(octoItem);

    await waitFor(() => {
      expect(putBodies).toEqual([
        { url: `${PR}/acting`, method: "PUT", body: { identityKey: "u-octo" } },
      ]);
    });
    await waitFor(() => {
      const updated = screen.getByRole("button", { name: "This tab acts as @octocat" });
      expect(updated.querySelector("[data-identity-login]")?.textContent).toBe("octocat");
    });
  });

  it("each switcher item shows its identity's tone dot, in the auth answer's order", async () => {
    seedActing(twoIdentities);
    queryClient.setQueryData(
      authKey(),
      makeAuth({ identities: [identity("u-octo", "octocat"), identity("u-hubot", "hubot")] }),
    );
    renderChip();
    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    const toneOf = (login: string): string | null | undefined =>
      within(menu)
        .getByRole("menuitemradio", { name: `@${login}` })
        .querySelector("[data-identity-dot]")
        ?.getAttribute("data-identity-dot");
    expect(toneOf("octocat")).toBe("purple");
    expect(toneOf("hubot")).toBe("teal");
  });

  it("the chip is disabled while the PR has a pending write", async () => {
    seedActing(twoIdentities);
    renderChip();

    const trigger = await findChip();
    expect(trigger.hasAttribute("disabled")).toBe(false);

    let finishWrite!: () => void;
    const pendingMutation = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["pr", prKey(ref), "comment"],
      mutationFn: () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    });
    const run = pendingMutation.execute(undefined);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "This tab acts as @hubot" }).hasAttribute("disabled"),
      ).toBe(true);
    });

    const disabledTrigger = screen.getByRole("button", { name: "This tab acts as @hubot" });
    const disabledWrap = disabledTrigger.closest("[data-tooltip-disabled-wrap]");
    expect(disabledWrap).not.toBeNull();
    fireEvent.focus(disabledWrap!);
    expect(screen.getByRole("tooltip").textContent).toBe("Wait for this PR's writes to finish");
    fireEvent.blur(disabledWrap!);

    await act(async () => {
      finishWrite();
      await run;
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "This tab acts as @hubot" }).hasAttribute("disabled"),
      ).toBe(false);
    });
  });

  // The PR's plain posts (no cache of their own to patch) count as its writes too: a switch
  // while one posts would discard the landed write's answer ("Response discarded…").
  const plainWrites: Array<{ name: string; tail: string; start: () => Promise<unknown> }> = [
    {
      name: "enable auto-merge",
      tail: "/merge/enable-auto",
      start: () =>
        enableAutoMerge({
          action: "enable_auto_merge",
          pin: "pin-1",
          method: "SQUASH",
          expectedHeadOid: "a".repeat(40),
        }),
    },
    { name: "disable auto-merge", tail: "/merge/disable-auto", start: () => disableAutoMerge() },
    { name: "leave the merge queue", tail: "/merge/dequeue", start: () => dequeueFromMergeQueue() },
    {
      name: "update the branch",
      tail: "/merge/update-branch",
      start: () =>
        updateBranch("MERGE", {
          headRefOid: "a".repeat(40),
          headRefName: "f",
          baseRefName: "main",
        }),
    },
    {
      name: "upload an attachment",
      tail: "/attachments",
      start: () => uploadAttachment(new File(["png"], "shot.png", { type: "image/png" })),
    },
  ];

  it.each(plainWrites)(
    "the chip is disabled while a plain PR write posts: $name",
    async ({ tail, start }) => {
      let land!: () => void;
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url === `${PR}${tail}`
            ? new Promise<Response>((resolve) => {
                land = () => resolve(json(200, { url: "https://x/y.png" }, twoIdentities.revision));
              })
            : Promise.resolve(json(200, {}, twoIdentities.revision)),
        ),
      );
      seedActing(twoIdentities);
      renderChip();
      expect((await findChip()).hasAttribute("disabled")).toBe(false);

      const write = start().catch(() => {});
      await waitFor(() => expect(land).toBeDefined());
      await waitFor(() => expect(chip().hasAttribute("disabled")).toBe(true));

      await act(async () => {
        land();
        await write;
      });
      await waitFor(() => expect(chip().hasAttribute("disabled")).toBe(false));
    },
  );

  // They go to purr's own server, which owns the offline answer: an offline browser still
  // posts them, and the server's 503 surfaces at once (no paused mutation, no held chip).
  it.each(plainWrites)(
    "a plain PR write posts while the browser is offline: $name",
    async ({ tail, start }) => {
      const posted = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (url === `${PR}${tail}`) posted();
          return Promise.resolve(
            json(503, { error: "You're offline", offline: true }, twoIdentities.revision),
          );
        }),
      );
      seedActing(twoIdentities);
      onlineManager.setOnline(false);
      try {
        await expect(start()).rejects.toBeInstanceOf(OfflineError);
        expect(posted).toHaveBeenCalledTimes(1);
        expect(queryClient.isMutating()).toBe(0);
      } finally {
        onlineManager.setOnline(true);
      }
    },
  );

  it("drops an open menu request when a PR write starts and clears on unmount", async () => {
    seedActing(twoIdentities);
    const { unmount } = renderChip();
    await findChip();

    act(() => setIdentityMenuOpenFor(prKey(ref)));
    expect(await screen.findByRole("menu")).toBeTruthy();

    let finishWrite!: () => void;
    const pendingMutation = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["pr", prKey(ref), "comment"],
      mutationFn: () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    });
    const run = pendingMutation.execute(undefined);

    await waitFor(() => {
      expect(useUi.getState().identityMenuOpenFor).toBeNull();
      expect(screen.queryByRole("menu")).toBeNull();
    });

    await act(async () => {
      finishWrite();
      await run;
    });

    act(() => setIdentityMenuOpenFor(prKey(ref)));
    expect(await screen.findByRole("menu")).toBeTruthy();
    unmount();
    expect(useUi.getState().identityMenuOpenFor).toBeNull();
  });

  it("closing the chip menu retires the chip hint, opening it does not", async () => {
    seedActing(twoIdentities);
    renderChip();

    fireEvent.click(await findChip());
    await screen.findByRole("menu");
    expect(useUi.getState().dismissedHints).not.toContain("tab-identity");

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(useUi.getState().dismissedHints).toContain("tab-identity");
  });

  it("choosing an identity in the chip menu retires the chip hint", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json(200, twoIdentities, twoIdentities.revision))),
    );
    seedActing(twoIdentities);
    renderChip();

    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    expect(useUi.getState().dismissedHints).not.toContain("tab-identity");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "@octocat" }));
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    expect(useUi.getState().dismissedHints).toContain("tab-identity");
  });

  it("shows a failure toast if switching fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json(500, { error: "boom" }, twoIdentities.revision))),
    );
    seedActing(twoIdentities);
    renderChip();

    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "@octocat" }));

    await waitFor(() => {
      expect(useUi.getState().toast?.message).toContain("Couldn't switch this tab's identity");
    });
  });

  it("Forget for a repo choice shows only the repo name with owner/repo as title", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-hubot", login: "hubot" };
    const deletes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const forgotten: PrActingPayload = { ...twoIdentities, remembered: null };
        if (url === `${PR}/acting/remembered` && method === "DELETE") {
          deletes.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          return Promise.resolve(json(200, forgotten, forgotten.revision));
        }
        return Promise.resolve(json(200, forgotten, forgotten.revision));
      }),
    );
    seedActing({ ...twoIdentities, remembered });
    renderChip();

    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    const forget = within(menu).getByRole("menuitem", { name: "Forget @hubot for purr" });
    expect(forget.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");
    fireEvent.click(forget);

    await waitFor(() => expect(deletes).toEqual([{ scope: "repo", identityKey: "u-hubot" }]));
  });

  it("Forget forgets an owner-scoped remembered choice", async () => {
    const remembered = { scope: "owner" as const, identityKey: "u-hubot", login: "hubot" };
    const deletes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const forgotten: PrActingPayload = { ...twoIdentities, remembered: null };
        if (url === `${PR}/acting/remembered` && method === "DELETE") {
          deletes.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          return Promise.resolve(json(200, forgotten, forgotten.revision));
        }
        return Promise.resolve(json(200, forgotten, forgotten.revision));
      }),
    );
    seedActing({ ...twoIdentities, remembered });
    renderChip();

    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    const forget = within(menu).getByRole("menuitem", {
      name: "Forget @hubot for everything under octo",
    });
    expect(forget.querySelector("[title]")?.getAttribute("title")).toBe(
      "Forget @hubot for everything under octo",
    );
    fireEvent.click(forget);

    await waitFor(() => expect(deletes).toEqual([{ scope: "owner", identityKey: "u-hubot" }]));
    await waitFor(() =>
      expect(queryClient.getQueryData<PrActingPayload>(actingKey(ref))?.remembered).toBeNull(),
    );
  });

  it("disables Forget alongside the radio items when a write starts while the menu is still mounted", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-hubot", login: "hubot" };
    const deletes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (
          url === `${PR}/acting/remembered` &&
          (init?.method ?? "GET").toUpperCase() === "DELETE"
        ) {
          deletes.push(init?.body);
        }
        return Promise.resolve(json(200, twoIdentities, twoIdentities.revision));
      }),
    );
    seedActing({ ...twoIdentities, remembered });
    renderChip();

    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    // Keep Base UI's popup mounted in its close-transition window when `open` flips false.
    let finishAnim!: () => void;
    const animDone = new Promise<undefined>((resolve) => {
      finishAnim = () => resolve(undefined);
    });
    Reflect.set(menu, "getAnimations", () => [{ finished: animDone }]);

    let finishWrite!: () => void;
    const pendingMutation = queryClient.getMutationCache().build(queryClient, {
      mutationKey: ["pr", prKey(ref), "comment"],
      mutationFn: () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        }),
    });
    const run = pendingMutation.execute(undefined);

    await waitFor(() => {
      const forget = document.querySelector("[data-identity-forget]");
      expect(forget).not.toBeNull();
      expect(forget?.getAttribute("aria-disabled")).toBe("true");
      for (const radio of document.querySelectorAll('[role="menuitemradio"]')) {
        expect(radio.getAttribute("aria-disabled")).toBe("true");
      }
    });
    fireEvent.click(document.querySelector("[data-identity-forget]")!);
    expect(deletes).toEqual([]);

    await act(async () => {
      finishAnim();
      finishWrite();
      await run;
    });
  });

  it("with nothing remembered the chip menu offers no Forget", async () => {
    seedActing({ ...twoIdentities, remembered: null });
    renderChip();
    fireEvent.click(await findChip());
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /^Forget/ })).toBeNull();
  });

  it("the chip offers Forget only when a choice is remembered", async () => {
    const remembered = { scope: "repo" as const, identityKey: "u-hubot", login: "hubot" };
    const deletes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const forgotten: PrActingPayload = { ...twoIdentities, remembered: null };
        if (url === `${PR}/acting/remembered` && method === "DELETE") {
          deletes.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
          return Promise.resolve(json(200, forgotten, forgotten.revision));
        }
        return Promise.resolve(json(200, forgotten, forgotten.revision));
      }),
    );

    seedActing({ ...twoIdentities, remembered: null });
    renderChip();

    fireEvent.click(await findChip());
    let menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: "@hubot" })).toBeTruthy();
    expect(within(menu).getByRole("menuitemradio", { name: "@octocat" })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: /^Forget/ })).toBeNull();
    expect(menu.querySelector("[data-identity-forget]")).toBeNull();
    expect(menu.querySelector('[role="separator"]')).toBeNull();

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    act(() => {
      seedActing({ ...twoIdentities, remembered });
    });
    fireEvent.click(chip());
    menu = await screen.findByRole("menu");
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    const forget = within(menu).getByRole("menuitem", { name: "Forget @hubot for purr" });
    expect(forget.hasAttribute("data-identity-forget")).toBe(true);
    expect(forget.querySelector("[title]")?.getAttribute("title")).toBe("octo/purr");

    fireEvent.click(forget);
    await waitFor(() => expect(deletes).toEqual([{ scope: "repo", identityKey: "u-hubot" }]));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(chip());
    menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /^Forget/ })).toBeNull();
    expect(menu.querySelector("[data-identity-forget]")).toBeNull();
    expect(menu.querySelector('[role="separator"]')).toBeNull();
  });

  it("with one identity none of the routing UI renders", () => {
    const singleIdentity: PrActingPayload = {
      identityKey: "u-octo",
      scopes,
      login: "octocat",
      revision: "rev-octo",
      notice: null,
      choices: [],
    };
    const surface = (
      <QueryClientProvider client={queryClient}>
        <IdentityChip pr={ref} />
        <TabIdentityNotice openAsShown={false} />
        <OpenAsChoices pr={ref} offer={true}>
          <button type="button">Try again</button>
        </OpenAsChoices>
        <IdentityWriteQuestion />
      </QueryClientProvider>
    );

    seedActing(singleIdentity);
    const { container, rerender } = render(surface);

    expect(container.querySelector("[data-identity-chip]")).toBeNull();
    expect(container.querySelector("[data-identity-sep]")).toBeNull();
    expect(document.querySelector("[data-identity-menu]")).toBeNull();
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("[data-open-as]")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Open as/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Even if a single-identity payload carried notice/remembered fields, empty choices keep everything unmounted.
    seedActing({
      ...singleIdentity,
      notice: { reason: "default", from: null },
      remembered: { scope: "repo", identityKey: "u-octo", login: "octocat" },
    });
    rerender(surface);
    act(() => setIdentityMenuOpenFor(prKey(ref)));

    expect(container.querySelector("[data-identity-chip]")).toBeNull();
    expect(container.querySelector("[data-identity-sep]")).toBeNull();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.querySelector("[data-tab-identity-notice]")).toBeNull();
    expect(document.querySelector('[data-discovery-hint="tab-identity"]')).toBeNull();
    expect(container.querySelector("[data-open-as]")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses persisted identity color and custom label on the chip and switcher menu", async () => {
    const labeled: PrActingPayload = {
      identityKey: "u-mona",
      scopes,
      login: "mona",
      label: "Work",
      color: "coral",
      revision: "rev-mona",
      notice: null,
      choices: [{ identityKey: "u-octo", login: "octocat", color: "amber", label: "Personal" }],
    };
    seedActing(labeled);
    render(
      <QueryClientProvider client={queryClient}>
        <IdentityChip pr={ref} />
      </QueryClientProvider>,
    );

    const chipBtn = await screen.findByRole("button", { name: "This tab acts as Work (@mona)" });
    expect(chipBtn.querySelector("[data-identity-login]")?.textContent).toBe("Work");
    expect(chipBtn.querySelector('[data-identity-dot="coral"]')).not.toBeNull();

    fireEvent.click(chipBtn);
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toContain("Work");
    expect(menu.textContent).toContain("@mona");
    expect(menu.textContent).toContain("Personal");
    expect(menu.textContent).toContain("@octocat");
    expect(menu.querySelector('[data-identity-dot="amber"]')).not.toBeNull();
  });
});
