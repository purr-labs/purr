// Two servers in use at once: what is done with an account is asked of the server the account is
// on, and one server's accounts moving leaves alone what is of the other.

import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowseSource, HostEntry, PrActingPayload, PrRefPayload } from "@purr/api-types";

import { post } from "./api.ts";
import { HeaderSettingsSlot } from "./components/HeaderSettingsSlot.tsx";
import { IdentityConfirmDialog } from "./components/IdentityConfirmNotice.tsx";
import {
  BrowseIdentityFilter,
  BrowseIdentityPrompt,
  IdentityChipMenu,
  IdentityWriteSheet,
  NoticeBanner,
} from "./components/multiIdentityUi.tsx";
import { SettingsIdentities } from "./components/SettingsIdentities.tsx";
import { OfflineIndicator } from "./components/OfflineIndicator.tsx";
import { PrRevisionProvider } from "./components/PrRevisionProvider.tsx";
import { hostReadScope } from "./lib/prRef.ts";
import { actingKey, installPrScope, type ActingAnswer } from "./queries/acting.ts";
import { captureScopeFence } from "./queries/clientEpoch.ts";
import { useSignInAuth } from "./queries/auth.ts";
import { useAccountsHost } from "./queries/hosts.ts";
import { identityQueryKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { awaitIdentityConfirmation, settleIdentityConfirmation, useUi } from "./store.ts";
import { makeConnectivity, resetUi, testRef } from "./test/fixtures.tsx";
import {
  authOn,
  hostsAnswer,
  isHostsUrl,
  loadingHost,
  OTHER_HOST as GHE,
  readyHost,
  seedHosts,
  signedOutOn,
  TEST_HOST as DOTCOM,
} from "./test/hosts.ts";

const onGhe: PrRefPayload = {
  ...testRef(1, { repoPath: "octo/smoke", locator: `${GHE}/smoke/1` }),
  host: GHE,
};
const scopes: PrActingPayload["scopes"] = {
  repo: { key: "smoke", label: "octo/smoke" },
  owner: { key: "octo", label: "octo" },
};
const OCTOCAT = `github:${DOTCOM}:octocat`;
const MONA = `github:${GHE}:mona`;
const dotcom = (over?: Parameters<typeof authOn>[2]): HostEntry =>
  readyHost(authOn(DOTCOM, "octocat", over));
const ghe = (over?: Parameters<typeof authOn>[2]): HostEntry =>
  readyHost(authOn(GHE, "mona", over));

const show = (ui: ReactNode): void => {
  render(
    <QueryClientProvider client={queryClient}>
      <PrRevisionProvider>{ui}</PrRevisionProvider>
    </QueryClientProvider>,
  );
};
/** Makes `change` and lets the page follow it. */
const settled = (change: () => void): Promise<void> =>
  act(async () => {
    change();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const button = (name: string): HTMLElement => screen.getByRole("button", { name });
const posted = (): string[] =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => init?.method === "POST")
    .map(([path]) => (typeof path === "string" ? path : ""));

let uninstallScope: (() => void) | undefined;
beforeEach(() => {
  resetUi({ booted: true, pr: onGhe, tabs: [onGhe] });
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
});
afterEach(() => {
  settleIdentityConfirmation(false);
  cleanup();
  uninstallScope?.();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("an account's own controls ask its server", () => {
  const filter = (sources: BrowseSource[]): void =>
    show(<BrowseIdentityFilter sources={sources} selected={null} onChange={() => {}} />);

  it("Load in the filter", async () => {
    seedHosts(dotcom(), ghe());
    filter([
      { identityKey: OCTOCAT, status: "ok" },
      { identityKey: MONA, status: "not-live" },
    ]);
    fireEvent.click(button("Load @mona"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/identities/load`]));
  });

  it("Load in the prompt", async () => {
    seedHosts(dotcom(), ghe());
    show(
      <BrowseIdentityPrompt
        sources={[{ identityKey: MONA, status: "not-live" }]}
        onShowAll={() => {}}
      />,
    );
    fireEvent.click(button("Load @mona"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/identities/load`]));
  });

  it("a refused keychain is tried again on the server it was refused for", async () => {
    seedHosts(dotcom(), ghe({ keychainRetry: true }));
    filter([
      { identityKey: OCTOCAT, status: "signed-out" },
      { identityKey: MONA, status: "signed-out" },
      { identityKey: "another", status: "ok" },
    ]);
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/keychain-retry`]));
  });

  const acting: PrActingPayload = {
    identityKey: MONA,
    login: "mona",
    revision: `${GHE}.1`,
    notice: { reason: "default", from: null },
    choices: [{ identityKey: "another", login: "hubot" }],
    scopes,
  };
  const notice = (answer: PrActingPayload): void =>
    show(<NoticeBanner pr={onGhe} acting={answer} openAsShown={false} onFailure={() => {}} />);

  it("a PR's notice: Check again", async () => {
    seedHosts(dotcom(), ghe());
    notice({
      ...acting,
      needsAuthorising: [{ identityKey: MONA, login: "mona", org: "octo", url: null }],
    });
    fireEvent.click(button("Check again"));
    await waitFor(() =>
      expect(posted()).toEqual([`/api/hosts/${GHE}/auth/identities/reach-refresh`]),
    );
  });

  it("a PR's notice: Try again", async () => {
    seedHosts(dotcom(), ghe());
    notice({ ...acting, notice: null, keychainRefused: "The keychain refused." });
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/keychain-retry`]));
  });
});

it("the chip and the question before a post name the server of a login that is on both", () => {
  seedHosts(dotcom(), readyHost(authOn(GHE, "octocat")));
  const acting: ActingAnswer = {
    identityKey: `github:${GHE}:octocat`,
    login: "octocat",
    revision: `${GHE}.1`,
    notice: null,
    choices: [{ identityKey: "another", login: "hubot" }],
    scopes,
    previousRevision: null,
    incarnation: null,
  };
  uninstallScope = installPrScope();
  queryClient.setQueryData(actingKey(onGhe), acting);
  show(
    <>
      <IdentityChipMenu pr={onGhe} acting={acting} onFailure={() => {}} />
      <IdentityWriteSheet
        pending={{ pr: onGhe, promise: Promise.resolve(false), settle: () => {} }}
      />
    </>,
  );
  expect(document.querySelector("[data-identity-chip]")?.textContent).toContain(
    "octocat on ghe.example.com",
  );
  expect(screen.getByRole("dialog").textContent).toContain("Post as @octocat on ghe.example.com?");
});

describe("the question about an unconfirmed account", () => {
  const COPY = "purr is using @mona for ghe.example.com, signed in via GitHub CLI.";

  it("is about the server's own, and closes as that one's default account changes", async () => {
    seedHosts(dotcom(), ghe());
    show(<IdentityConfirmDialog />);
    let kept: boolean | undefined;
    act(() => {
      void awaitIdentityConfirmation(null, GHE).then((answer) => (kept = answer));
    });
    expect(screen.getByRole("dialog").textContent).toContain(COPY);
    await act(async () => seedHosts(dotcom({ revision: "moved" }), ghe()));
    expect(screen.getByRole("dialog").textContent).toContain(COPY);
    await act(async () => seedHosts(dotcom({ revision: "moved" }), ghe({ revision: "moved" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(kept).toBe(false);
  });

  it("is asked of each server on its own", async () => {
    seedHosts(dotcom(), ghe());
    const first = awaitIdentityConfirmation(null, DOTCOM);
    const second = awaitIdentityConfirmation(null, GHE);
    settleIdentityConfirmation(true);
    await expect(first).resolves.toBe(true);
    await waitFor(() => expect(useUi.getState().pendingConfirmation?.host).toBe(GHE));
    settleIdentityConfirmation(false);
    await expect(second).resolves.toBe(false);
  });

  it("is about the default account for a PR its server's default serves", async () => {
    seedHosts(dotcom(), ghe());
    uninstallScope = installPrScope();
    queryClient.setQueryData(actingKey(onGhe), {
      identityKey: MONA,
      login: "mona",
      revision: `${GHE}.1`,
      notice: null,
      choices: [],
      scopes,
      previousRevision: null,
      incarnation: null,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { message: "account is not confirmed", code: "account-unconfirmed" },
          { status: 409, headers: { "x-purr-account": `${GHE}.1` } },
        ),
      ),
    );
    show(<IdentityConfirmDialog />);
    const write = post(`/api/pr/${encodeURIComponent(onGhe.locator)}/review/comments`, {});
    const refused = expect(write).rejects.toThrow();
    await waitFor(() =>
      expect(useUi.getState().pendingConfirmation).toMatchObject({ identity: null, host: GHE }),
    );
    settleIdentityConfirmation(false);
    await refused;
  });
});

describe("one server's accounts moving", () => {
  it("reads the open PRs' details again whichever server it is", () => {
    seedHosts(dotcom(), ghe());
    const before = identityQueryKey("prs", "all");
    seedHosts(dotcom(), ghe({ revision: "moved" }));
    expect(identityQueryKey("prs", "all")).not.toEqual(before);
  });

  it("discards what was being read of that server alone", () => {
    seedHosts(dotcom(), ghe());
    const holds = captureScopeFence(hostReadScope(GHE));
    seedHosts(dotcom({ revision: "moved" }), ghe());
    expect(holds()).toBe(true);
    seedHosts(dotcom({ revision: "moved" }), ghe({ revision: "moved" }));
    expect(holds()).toBe(false);
  });
});

it("a view of no PR acts on the first server that is ready", () => {
  seedHosts(loadingHost(DOTCOM), ghe());
  expect(renderHook(useAccountsHost).result.current).toBe(GHE);
});

it("a server that couldn't be started has no account that can act", () => {
  resetUi({ booted: true, pr: null, tabs: [], showDiscoveryHints: true });
  seedHosts(readyHost(signedOutOn(DOTCOM)), {
    ...loadingHost(GHE),
    state: { phase: "failed", error: "unreachable" },
  });
  show(<HeaderSettingsSlot />);
  expect(document.querySelector("[data-guide-pill]")).toBeNull();
});

it("sent comments say the server they were sent to", async () => {
  const synced = (at: string | null): HostEntry =>
    readyHost(
      authOn(GHE, "mona"),
      makeConnectivity({ lastSync: at === null ? null : { at, synced: 2, failed: 0 } }),
    );
  seedHosts(dotcom(), synced(null));
  show(<OfflineIndicator />);
  act(() => seedHosts(dotcom(), synced("2026-09-21T00:00:00Z")));
  await waitFor(() =>
    expect(useUi.getState().toast?.message).toBe("Synced 2 pending comments to ghe.example.com"),
  );
});

describe("a form that is open stays with the server it was opened for", () => {
  const token = (): HTMLInputElement => screen.getByLabelText("Personal access token");
  const section = (): string | null =>
    screen.getByRole("region", { name: /^GitHub identities/ }).getAttribute("aria-label");
  /** Settings while only the second server is ready, then the first one is too. */
  const withFirstReadyLater = async (
    over: Parameters<typeof authOn>[2],
    meanwhile: () => void | Promise<void>,
  ): Promise<void> => {
    seedHosts(loadingHost(DOTCOM), ghe(over));
    show(<SettingsIdentities />);
    await meanwhile();
    await settled(() => seedHosts(dotcom(), ghe(over)));
  };

  it("a token goes to the server it was typed for", async () => {
    await withFirstReadyLater({}, () => {
      fireEvent.click(button("Add identity"));
      fireEvent.change(token(), { target: { value: "ghp_mona" } });
    });
    expect(token().value).toBe("ghp_mona");
    fireEvent.click(button("Sign in with token"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/token`]));
    expect(section()).toBe("GitHub identities on ghe.example.com");
  });

  it("a device sign-in under way is cancelled where it was started", async () => {
    vi.stubGlobal("open", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        if (isHostsUrl(path)) {
          return Promise.resolve(Response.json(hostsAnswer(loadingHost(DOTCOM), ghe())));
        }
        return path.endsWith("/auth/device") && init?.method === "POST"
          ? Promise.resolve(
              Response.json({
                flowId: "flow",
                userCode: "AB-CD",
                verificationUri: "",
                expiresAt: "2099-01-01T00:00:00Z",
              }),
            )
          : new Promise<Response>(() => {});
      }),
    );
    await withFirstReadyLater({}, async () => {
      fireEvent.click(button("Add identity"));
      fireEvent.click(button("Sign in with GitHub"));
      await screen.findByText("AB-CD");
    });
    expect(screen.getByText("AB-CD")).toBeDefined();
    fireEvent.click(button("Cancel"));
    const cancelled = (): string[] =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([, init]) => init?.method === "DELETE")
        .map(([path]) => (typeof path === "string" ? path : ""));
    await waitFor(() => expect(cancelled()).toEqual([`/api/hosts/${GHE}/auth/device`]));
  });

  it("an account's label is saved, and its orgs checked, where the account is", async () => {
    const mona = {
      ...authOn(GHE, "mona").identities[0]!,
      needsAuthorising: [{ org: "octo", url: null }],
    };
    await withFirstReadyLater({ identities: [mona] }, async () => {
      fireEvent.click(button("Customize @mona"));
      fireEvent.change(await screen.findByLabelText("Identity label"), {
        target: { value: "Work" },
      });
    });
    expect(screen.getByLabelText<HTMLInputElement>("Identity label").value).toBe("Work");
    fireEvent.click(button("Save"));
    await waitFor(() => expect(posted()).toEqual([`/api/hosts/${GHE}/auth/identities/profile`]));
    fireEvent.click(screen.getByLabelText("Check again for @mona"));
    await waitFor(() =>
      expect(posted()).toContain(`/api/hosts/${GHE}/auth/identities/reach-refresh`),
    );
  });

  it("it closes once that server is no longer listed", async () => {
    await withFirstReadyLater({}, () => {
      fireEvent.click(button("Add identity"));
      fireEvent.change(token(), { target: { value: "ghp_mona" } });
    });
    await settled(() => seedHosts(dotcom()));
    expect(screen.queryByLabelText("Personal access token")).toBeNull();
    expect(section()).toBe("GitHub identities");
    fireEvent.click(button("Add identity"));
    expect(token().value).toBe("");
  });

  it("it stays with the only server when another is added before it", async () => {
    seedHosts(dotcom());
    show(<SettingsIdentities />);
    fireEvent.click(button("Add identity"));
    fireEvent.change(token(), { target: { value: "ghp_mona" } });
    await settled(() => seedHosts(ghe(), dotcom()));
    expect(section()).toBe("GitHub identities on github.com");
    expect(token().value).toBe("ghp_mona");
  });

  it("the section says which server has no account", () => {
    seedHosts(loadingHost(DOTCOM), readyHost(signedOutOn(GHE)));
    show(<SettingsIdentities />);
    expect(screen.getByText("Not signed in to ghe.example.com.")).toBeDefined();
  });

  it("the sign-in screen too", async () => {
    resetUi({ booted: true, pr: null, tabs: [] });
    const failed: HostEntry = {
      ...loadingHost(DOTCOM),
      state: { phase: "failed", error: "unreachable" },
    };
    seedHosts(failed, readyHost(signedOutOn(GHE)));
    const { result } = renderHook(useSignInAuth);
    expect(result.current?.host).toBe(GHE);
    await settled(() => seedHosts(readyHost(signedOutOn(DOTCOM)), readyHost(signedOutOn(GHE))));
    expect(result.current?.host).toBe(GHE);
    await settled(() => seedHosts(readyHost(signedOutOn(DOTCOM))));
    expect(result.current?.host).toBe(DOTCOM);
  });
});
