import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { LocalChangeOfferPayload } from "@purr/api-types";

import { TOUR_STEP_IDS } from "../lib/demoTour.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { launchKey } from "../queries.ts";
import { openPr } from "../actions.ts";
import { sessionQuery, useSession } from "../queries/session.ts";
import { queryClient } from "../queryClient.ts";
import { closeTab, useUi } from "../store.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { useTourFollow } from "../tourChange.ts";
import { DemoOfferBanner, DemoOfferFooter } from "./DemoOffer.tsx";
import { launchAnswer } from "../test/hosts.ts";

const TYPESCRIPT = { id: "typescript", language: "TypeScript" };
const PYTHON = { id: "python", language: "Python" };

const OFFER: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:sandbox#1", number: 1 },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
  scenario: TYPESCRIPT,
};

const PYTHON_OFFER: LocalChangeOfferPayload = {
  ref: { ...fixtureRef, locator: "demo:local:python#1", number: 1 },
  title: "Cache verified session tokens with bounded TTL",
  tour: true,
  scenario: PYTHON,
};

/** The change a reset made in place of `OFFER`'s, as the landing data offers it after. */
const MADE_BY_RESET: LocalChangeOfferPayload = {
  ...OFFER,
  ref: { ...OFFER.ref, locator: "demo:local:sandbox#2", number: 2, needsAccount: false },
};

/** The change a reset made in place of `PYTHON_OFFER`'s. */
const PYTHON_MADE_BY_RESET: LocalChangeOfferPayload = {
  ...PYTHON_OFFER,
  ref: { ...PYTHON_OFFER.ref, locator: "demo:local:python#2", number: 2, needsAccount: false },
};

/** The app shell's active session read and its follow of tour changes, mounted as App does. */
const TourFollow = (): null => {
  useSession();
  useTourFollow();
  return null;
};

const seedOffers = (localChanges: LocalChangeOfferPayload[]): void => {
  queryClient.setQueryData(launchKey, launchAnswer({ localChanges }));
};

const renderOffer = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider client={queryClient}>
      <TourFollow />
      {ui}
    </QueryClientProvider>,
  );

const reply = (status: number, body: unknown) => ({
  ok: status < 400,
  status,
  json: () => Promise.resolve(body),
  text: () => Promise.resolve(JSON.stringify(body)),
});

/** The caret, and the menu it labels (Base UI names the popup by its trigger). */
const LANGUAGES = "Choose the demo's language";

const UNSERVED = { error: "demo serves no change", code: "unserved-change" };

/** Opens the caret's language menu from the keyboard, as a keyboard user does. */
const openLanguages = async (place: "landing" | "signin"): Promise<HTMLElement> => {
  const caret = screen.getByRole("button", { name: LANGUAGES });
  expect(caret.getAttribute("data-demo-languages")).toBe(place);
  act(() => {
    caret.focus();
  });
  fireEvent.keyDown(caret, { key: "ArrowDown" });
  return screen.findByRole("menu", { name: LANGUAGES });
};

const tabLocators = (): string[] => useUi.getState().tabs.map((tab) => tab.locator);

describe("DemoOffer", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUiState();
    resetUi({ pr: null, tabs: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("opens the change the server offers, by the ref the server gave", () => {
    seedOffers([OFFER]);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().pr?.locator).toBe("demo:local:sandbox#1");
  });

  it("with one demo on offer, offers no choice of language", () => {
    seedOffers([OFFER]);
    renderOffer(
      <>
        <DemoOfferBanner />
        <DemoOfferFooter />
      </>,
    );
    expect(screen.queryByRole("button", { name: LANGUAGES })).toBeNull();
    expect(screen.queryByText(/, in TypeScript/)).toBeNull();
  });

  it("offers nothing when the server offers no change with a tour", () => {
    seedOffers([{ ...OFFER, tour: false }]);
    renderOffer(
      <>
        <DemoOfferBanner />
        <DemoOfferFooter />
      </>,
    );
    expect(screen.queryByText("Try the demo")).toBeNull();
  });

  it("stays dismissed once dismissed", () => {
    seedOffers([OFFER]);
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByLabelText("Dismiss the demo offer"));
    expect(document.querySelector("[data-demo-offer]")).toBeNull();
    expect(readGlobal().tourOfferDismissed).toBe(true);
  });

  it("an opened offer is followed, with its scenario, until its tab closes", () => {
    seedOffers([OFFER]);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    renderOffer(<DemoOfferBanner />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().tourFollowed).toEqual([
      { locator: OFFER.ref.locator, scenario: "typescript" },
    ]);
    act(() => {
      closeTab(OFFER.ref);
    });
    expect(useUi.getState().tourFollowed).toEqual([]);
  });

  it("the sign-in screen's offer opens the change too", () => {
    seedOffers([OFFER]);
    renderOffer(<DemoOfferFooter />);
    fireEvent.click(screen.getByText("Try the demo"));
    expect(useUi.getState().pr?.locator).toBe("demo:local:sandbox#1");
  });

  describe("a choice of languages", () => {
    it("one click opens the first demo the server offers, and the copy names every language", () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      renderOffer(<DemoOfferBanner />);
      expect(screen.getByText(/, in TypeScript or Python\./)).not.toBeNull();
      fireEvent.click(screen.getByText("Try the demo"));
      expect(useUi.getState().pr?.locator).toBe(OFFER.ref.locator);
      expect(useUi.getState().tourFollowed).toEqual([
        { locator: OFFER.ref.locator, scenario: "typescript" },
      ]);
    });

    it("the dashboard's caret opens from the keyboard, lists the languages in the server's order, and opens the one picked", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      renderOffer(<DemoOfferBanner />);
      const menu = await openLanguages("landing");
      const items = within(menu).getAllByRole("menuitem");
      expect(items.map((item) => item.textContent)).toEqual(["TypeScript", "Python"]);
      await waitFor(() => expect(document.activeElement).toBe(items[0]));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      await waitFor(() => expect(document.activeElement).toBe(items[1]));
      fireEvent.click(items[1]!);
      expect(useUi.getState().pr?.locator).toBe(PYTHON_OFFER.ref.locator);
      expect(useUi.getState().tourFollowed).toEqual([
        { locator: PYTHON_OFFER.ref.locator, scenario: "python" },
      ]);
      await waitFor(() => expect(screen.queryByRole("menu", { name: LANGUAGES })).toBeNull());
    });

    it("Escape closes the language menu without opening anything", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      renderOffer(<DemoOfferBanner />);
      await openLanguages("landing");
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu", { name: LANGUAGES })).toBeNull());
      expect(useUi.getState().tabs).toEqual([]);
    });

    it("the sign-in screen offers the same choice", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      renderOffer(<DemoOfferFooter />);
      expect(screen.getByText(/, in TypeScript or Python\./)).not.toBeNull();
      const menu = await openLanguages("signin");
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Python" }));
      expect(useUi.getState().pr?.locator).toBe(PYTHON_OFFER.ref.locator);
    });

    it("counts each language's tour on its own: the badge is the first demo's, the menu shows every one begun", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      useUi.setState({
        tourSteps: {
          python: {
            change: PYTHON_OFFER.ref.locator,
            steps: TOUR_STEP_IDS.slice(0, 2),
            evidence: {},
          },
          // Made on the TypeScript change a reset since replaced: not the offered one's.
          typescript: {
            change: "demo:local:sandbox#0",
            steps: TOUR_STEP_IDS.slice(0, 3),
            evidence: {},
          },
        },
      });
      renderOffer(<DemoOfferBanner />);
      // Nothing done in TypeScript: the one-click start is still a first try.
      expect(screen.getByText("Try the demo")).not.toBeNull();
      expect(screen.queryByText(/ done$/)).toBeNull();
      const menu = await openLanguages("landing");
      expect(
        within(menu).getByRole("menuitem", {
          name: `Python, 2 of ${TOUR_STEP_IDS.length} tour steps done`,
        }),
      ).not.toBeNull();
      expect(within(menu).getByRole("menuitem", { name: "TypeScript" })).not.toBeNull();
    });

    it("stays offered while one demo is open, and hides once every one is", () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      renderOffer(<DemoOfferBanner />);
      act(() => {
        openPr(OFFER.ref);
        useUi.setState({ pr: null });
      });
      expect(document.querySelector("[data-demo-offer]")).not.toBeNull();
      act(() => {
        openPr(PYTHON_OFFER.ref);
      });
      expect(document.querySelector("[data-demo-offer]")).toBeNull();
    });
  });

  describe("an offer the server no longer serves", () => {
    it("is read again once as it opens, and the change offered now for its language opens in its place", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      const fetch = vi.fn((url: string, _init?: RequestInit) =>
        url.endsWith("/api/launch")
          ? Promise.resolve(
              reply(200, launchAnswer({ localChanges: [MADE_BY_RESET, PYTHON_MADE_BY_RESET] })),
            )
          : url.includes(`${encodeURIComponent(PYTHON_OFFER.ref.locator)}/session`)
            ? Promise.resolve(reply(404, UNSERVED))
            : Promise.reject(new TypeError("not in this test")),
      );
      vi.stubGlobal("fetch", fetch);
      renderOffer(<DemoOfferBanner />);
      const menu = await openLanguages("landing");
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Python" }));
      // What the opened tab reads first.
      await queryClient.fetchQuery(sessionQuery(PYTHON_OFFER.ref)).catch(() => {});
      // Python's replacement, never TypeScript's, though the landing data offers that first.
      await waitFor(() =>
        expect(useUi.getState().pr?.locator).toBe(PYTHON_MADE_BY_RESET.ref.locator),
      );
      expect(tabLocators()).toEqual([PYTHON_MADE_BY_RESET.ref.locator]);
      expect(fetch.mock.calls.filter(([url]) => url.endsWith("/api/launch"))).toHaveLength(1);
      // Followed on, in its language, until its own session answers.
      expect(useUi.getState().tourFollowed).toEqual([
        { locator: PYTHON_MADE_BY_RESET.ref.locator, scenario: "python" },
      ]);
    });

    it("is closed with nothing opened when the landing data offers no change of its language", async () => {
      seedOffers([OFFER, PYTHON_OFFER]);
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, _init?: RequestInit) =>
          url.endsWith("/api/launch")
            ? Promise.resolve(reply(200, launchAnswer({ localChanges: [MADE_BY_RESET] })))
            : url.includes(`${encodeURIComponent(PYTHON_OFFER.ref.locator)}/session`)
              ? Promise.resolve(reply(404, UNSERVED))
              : Promise.reject(new TypeError("not in this test")),
        ),
      );
      renderOffer(<DemoOfferBanner />);
      const menu = await openLanguages("landing");
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Python" }));
      await queryClient.fetchQuery(sessionQuery(PYTHON_OFFER.ref)).catch(() => {});
      await waitFor(() => expect(tabLocators()).toEqual([]));
      // The landing read has answered: still nothing of another language opened.
      await waitFor(() =>
        expect(queryClient.getQueryData(launchKey)).toMatchObject({
          localChanges: [MADE_BY_RESET],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(tabLocators()).toEqual([]);
      expect(useUi.getState().pr).toBeNull();
    });

    it("whose landing data answers after the user moved to another tab opens the current demo in the background", async () => {
      seedOffers([OFFER]);
      let answerLanding!: () => void;
      const fetch = vi.fn((url: string, _init?: RequestInit) =>
        url.endsWith("/api/launch")
          ? new Promise((resolve) => {
              answerLanding = () =>
                resolve(reply(200, launchAnswer({ localChanges: [MADE_BY_RESET] })));
            })
          : url.includes(`${encodeURIComponent(OFFER.ref.locator)}/session`)
            ? Promise.resolve(reply(404, UNSERVED))
            : Promise.reject(new TypeError("not in this test")),
      );
      vi.stubGlobal("fetch", fetch);
      renderOffer(<DemoOfferBanner />);
      fireEvent.click(screen.getByText("Try the demo"));
      await queryClient.fetchQuery(sessionQuery(OFFER.ref)).catch(() => {});
      await waitFor(() => expect(answerLanding).toBeDefined());
      // The user moves to a GitHub PR's tab while the landing data is read again.
      const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
      act(() => {
        useUi.setState((state) => ({ pr: other, tabs: [...state.tabs, other] }));
      });
      await act(async () => {
        answerLanding();
      });
      await waitFor(() => expect(tabLocators()).toContain(MADE_BY_RESET.ref.locator));
      expect(useUi.getState().pr?.locator).toBe(other.locator);
    });

    it("whose session settles as the user moves to another tab is still followed: closed, and the current demo opened in the background", async () => {
      seedOffers([OFFER]);
      let refuseSession!: () => void;
      const fetch = vi.fn((url: string, _init?: RequestInit) =>
        url.endsWith("/api/launch")
          ? Promise.resolve(reply(200, launchAnswer({ localChanges: [MADE_BY_RESET] })))
          : url.includes(`${encodeURIComponent(OFFER.ref.locator)}/session`)
            ? new Promise((resolve) => {
                refuseSession = () => resolve(reply(404, UNSERVED));
              })
            : Promise.reject(new TypeError("not in this test")),
      );
      vi.stubGlobal("fetch", fetch);
      renderOffer(<DemoOfferBanner />);
      fireEvent.click(screen.getByText("Try the demo"));
      // The session request the opened tab made itself.
      await waitFor(() => expect(refuseSession).toBeDefined());
      const session = queryClient
        .getQueryCache()
        .find({ queryKey: sessionQuery(OFFER.ref).queryKey });
      // It settles refused, and the user moves to a GitHub PR's tab before anything renders it.
      const other = { ...fixtureRef, locator: "github:octo/widgets#3", number: 3 };
      await act(async () => {
        refuseSession();
        await session?.promise?.catch(() => {});
        openPr(other);
      });
      await waitFor(() => expect(tabLocators()).toContain(MADE_BY_RESET.ref.locator));
      expect(tabLocators()).not.toContain(OFFER.ref.locator);
      expect(useUi.getState().pr?.locator).toBe(other.locator);
    });
  });
});
