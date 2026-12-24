import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MAX_QUERY_LENGTH, plainQuery } from "@purr/search-query";

import { conversationFind } from "../lib/conversationFind.ts";
import { matchTexts, TextMatchError, type TextMatches } from "../lib/textMatch.ts";
import { notesKey, reviewKey, sessionKey } from "../queries.ts";
import { WebOriginContext } from "../queries/auth.ts";
import { useUi } from "../store.ts";
import {
  emptyNotes,
  fixtureRef,
  makeConversationComment,
  makeReview,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { ConversationPane } from "./ConversationPane.tsx";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";

// The setup file has loaded the find with the real matcher (through `actions.ts`): load it again.
vi.hoisted(() => vi.resetModules());

vi.mock("../lib/textMatch.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/textMatch.ts")>();
  return { ...actual, matchTexts: vi.fn(actual.matchTexts) };
});

vi.mock("../queries/artifacts.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/artifacts.ts")>()),
  useArtifactsNewest: () => ({ data: undefined }),
}));

const otherRef: typeof fixtureRef = {
  ...fixtureRef,
  number: 8,
  locator: `${fixtureRef.locator}-other`,
};

const renderPane = (): ReturnType<typeof render> => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const session = makeSession();
  for (const ref of [fixtureRef, otherRef]) {
    client.setQueryData(sessionKey(ref), session);
    client.setQueryData(
      reviewKey(ref),
      makeReview({
        conversation: [
          makeConversationComment({ id: "IC_1", body: "should **retry** once" }),
          makeConversationComment({ id: "IC_2", body: "no retry here" }),
        ],
      }),
    );
    client.setQueryData(notesKey(ref, session.snapshotId ?? "unbound"), emptyNotes);
  }
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <WebOriginContext.Provider value="https://github.com">{children}</WebOriginContext.Provider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );
  return render(<ConversationPane />, { wrapper });
};

const bar = (): HTMLElement => screen.getByRole("search", { name: "Find in conversation" });
const input = (): HTMLInputElement => within(bar()).getByRole<HTMLInputElement>("textbox");
const status = (): string | null => within(bar()).getByRole("status").textContent;
const pane = (): HTMLElement => screen.getByRole("complementary", { name: "Conversation" });

/** Whether the browser holds the reader's line itself, by scroll anchoring. */
const scrollAnchoring = (native: boolean): void => {
  vi.stubGlobal("CSS", { supports: () => native });
};

const openBar = (): void => {
  fireEvent.click(screen.getByRole("button", { name: "Find in conversation" }));
};
const type = (value: string): void => {
  fireEvent.change(input(), { target: { value } });
};

beforeEach(() => resetUi({ booted: true, conversationOpen: true, scope: "head" }));

afterEach(() => {
  act(() => conversationFind.close());
  conversationFind.typed(plainQuery(""));
  vi.mocked(matchTexts).mockReset();
  vi.restoreAllMocks();
});

describe("ConversationFindBar", () => {
  it("opens from the pane's header with the input focused; the button names no shortcut", async () => {
    renderPane();
    expect(screen.queryByRole("search")).toBeNull();
    const button = screen.getByRole("button", { name: "Find in conversation" });
    fireEvent.mouseEnter(button);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe("Find in conversation");
    openBar();
    expect(document.activeElement).toBe(input());
    expect(input().maxLength).toBe(MAX_QUERY_LENGTH);
  });

  it("counts the matches and steps with Enter, Shift+Enter and the buttons", async () => {
    renderPane();
    openBar();
    type("retry");
    await waitFor(() => expect(status()).toBe("1 of 2"));
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(status()).toBe("2 of 2");
    fireEvent.keyDown(input(), { key: "Enter", shiftKey: true });
    expect(status()).toBe("1 of 2");
    fireEvent.click(within(bar()).getByRole("button", { name: "Next match" }));
    expect(status()).toBe("2 of 2");
    fireEvent.click(within(bar()).getByRole("button", { name: "Previous match" }));
    expect(status()).toBe("1 of 2");
    type("nowhere at all");
    await waitFor(() => expect(status()).toBe("No matches"));
    type("");
    await waitFor(() => expect(status()).toBe(""));
  });

  it("says what is wrong with a query, a slow regex and a failed worker", async () => {
    renderPane();
    openBar();
    type("/(/");
    expect(status()).toBe("Invalid regex");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(within(bar()).getByRole("status").title).toContain("Invalid regex:");

    vi.mocked(matchTexts).mockImplementation((_, texts) =>
      Promise.resolve({ spans: texts.map(() => []), timedOut: true }),
    );
    type("/(a+)+$/");
    await waitFor(() => expect(status()).toBe("Timed out"));

    vi.mocked(matchTexts).mockImplementation((_, texts) =>
      Promise.resolve({
        spans: texts.map((text) => (text.includes("retry") ? [{ start: 0, end: 2 }] : [])),
        timedOut: true,
      }),
    );
    type("/(b+)+$/");
    await waitFor(() => expect(status()).toBe("1 of 2 · Timed out"));

    vi.mocked(matchTexts).mockRejectedValue(new TextMatchError("no worker"));
    type("/c/");
    await waitFor(() => expect(status()).toBe("Search failed"));
  });

  it("doesn't say there are no matches while a regex is still running", async () => {
    renderPane();
    openBar();
    let answer!: (found: TextMatches) => void;
    vi.mocked(matchTexts).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    type("/slow/");
    await act(async () => {
      await Promise.resolve();
    });
    expect(status()).toBe("");
    await act(async () => {
      answer({ spans: [], timedOut: false });
      await Promise.resolve();
    });
    expect(status()).toBe("No matches");
  });

  it("searches what an input method composes once it is finished", async () => {
    renderPane();
    openBar();
    type("retry");
    await waitFor(() => expect(status()).toBe("1 of 2"));
    fireEvent.compositionStart(input());
    type("retryに");
    expect(input().value).toBe("retryに");
    expect(conversationFind.getSnapshot().query).toEqual(plainQuery("retry"));
    // WebKit's keydown for the key that ends a composition doesn't say it is part of one.
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(status()).toBe("1 of 2");
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(bar()).toBeTruthy();
    fireEvent.compositionEnd(input());
    expect(conversationFind.getSnapshot().query).toEqual(plainQuery("retryに"));
    await waitFor(() => expect(status()).toBe("No matches"));
    expect(within(bar()).getByRole("status").title).toBe("No matches");
  });

  it("closes on Escape, telling nothing else, and leaves the keyboard in the pane", () => {
    renderPane();
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);
    try {
      openBar();
      fireEvent.keyDown(input(), { key: "Escape", isComposing: true });
      expect(onDocument).toHaveBeenCalledOnce();
      expect(bar()).toBeTruthy();
      fireEvent.keyDown(input(), { key: "Escape" });
      expect(onDocument).toHaveBeenCalledOnce();
    } finally {
      document.removeEventListener("keydown", onDocument);
    }
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(pane());
  });

  it("closes with the pane", () => {
    const { unmount } = renderPane();
    openBar();
    unmount();
    expect(conversationFind.getSnapshot().open).toBe(false);
  });

  it("closes when the PR changes, whose place is then restored without the bar", () => {
    scrollAnchoring(false);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    renderPane();
    const scrolledTo = (top: number): void => {
      pane().scrollTop = top;
      fireEvent.scroll(pane());
    };
    const showPr = (pr: typeof fixtureRef): void => act(() => useUi.setState({ pr }));
    scrolledTo(500);
    showPr(otherRef);
    scrolledTo(200);
    openBar();
    fireEvent.scroll(pane());

    showPr(fixtureRef);
    expect(screen.queryByRole("search")).toBeNull();
    expect(pane().scrollTop).toBe(500);
    showPr(otherRef);
    expect(pane().scrollTop).toBe(200);
  });
});

describe("the reader's place as the bar opens and closes", () => {
  const openedAndClosedFrom = (top: number): number[] => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    renderPane();
    pane().scrollTop = top;
    openBar();
    const opened = pane().scrollTop;
    fireEvent.keyDown(input(), { key: "Escape" });
    return [opened, pane().scrollTop];
  };

  it("holds their line where the browser doesn't", () => {
    scrollAnchoring(false);
    expect(openedAndClosedFrom(200)).toEqual([240, 200]);
  });

  it("covers nothing at the very top", () => {
    scrollAnchoring(false);
    expect(openedAndClosedFrom(0)).toEqual([0, 0]);
  });

  it("leaves it to a browser with scroll anchoring", () => {
    scrollAnchoring(true);
    expect(openedAndClosedFrom(200)).toEqual([200, 200]);
  });
});

describe("going to a match", () => {
  const box = (left: number, top: number, width: number, height: number): DOMRect =>
    new DOMRect(left, top, width, height);

  /** The pane shows 0–600, its header ends at 80 and the merge box starts at 500. */
  const layOut = (match: () => DOMRect): void => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.matches("[data-conversation-head]")) return box(0, 0, 400, 80);
      if (this.matches("[data-merge-box]")) return box(0, 500, 400, 100);
      if (this.matches("[data-conversation-pane]")) return box(0, 0, 400, 600);
      return box(0, 0, 0, 0);
    });
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(match);
    vi.spyOn(Range.prototype, "getClientRects").mockImplementation(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its length is read
      () => [match()] as unknown as DOMRectList,
    );
  };
  const withMergeBox = (): void => {
    const mergeBox = document.createElement("section");
    mergeBox.setAttribute("data-merge-box", "");
    pane().append(mergeBox);
  };
  const goToMatch = async (): Promise<void> => {
    openBar();
    type("retry");
    await waitFor(() => expect(status()).toBe("1 of 2"));
  };

  it.each([
    ["under the header and bar", 60, 1000 + (60 - 280)],
    ["under the merge box", 490, 1000 + (490 - 280)],
    ["far below", 2000, 1000 + (2000 - 280)],
    ["just clear of the header", 80, 1000],
    ["just clear of the merge box", 480, 1000],
  ])("brings one %s to the middle of what shows, or stays", async (_, top, scrolledTo) => {
    renderPane();
    withMergeBox();
    layOut(() => box(10, top, 30, 20));
    pane().scrollTop = 1000;
    await goToMatch();
    expect(pane().scrollTop).toBe(scrolledTo);
  });

  it("stays when the match has no box to go to", async () => {
    renderPane();
    withMergeBox();
    layOut(() => box(0, 0, 0, 0));
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      document.createElement("div").getClientRects(),
    );
    pane().scrollTop = 1000;
    await goToMatch();
    expect(pane().scrollTop).toBe(1000);
  });

  it("shows the beginning of one too long to fit", async () => {
    renderPane();
    withMergeBox();
    layOut(() => box(10, 300, 30, 900));
    pane().scrollTop = 1000;
    await goToMatch();
    expect(pane().scrollTop).toBe(1000 + (300 - 80));
  });

  it("scrolls a wide block around it sideways, and only when it doesn't show there", async () => {
    renderPane();
    withMergeBox();
    const wide = document.querySelector<HTMLElement>("[data-comment-card] .comment-body")!;
    wide.style.overflowX = "auto";
    vi.spyOn(wide, "clientWidth", "get").mockReturnValue(200);
    vi.spyOn(wide, "scrollWidth", "get").mockReturnValue(2000);
    layOut(() => box(900 - wide.scrollLeft, 200, 40, 20));
    pane().scrollTop = 1000;
    await goToMatch();
    // The block shows 0–200, so the match's 40px start at 80.
    expect(wide.scrollLeft).toBe(820);
    expect(pane().scrollTop).toBe(1000);

    wide.scrollLeft = 750;
    fireEvent.keyDown(input(), { key: "Enter" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(status()).toBe("1 of 2");
    expect(wide.scrollLeft).toBe(750);
  });
});
