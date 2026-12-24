// The Conversation pane keeps the reader's place through its own place keeper
// (lib/placeKeeper.ts) on engines without scroll anchoring (WebKit): every
// part of the conversation document is a block, the per-PR scroll restore
// and footnote jumps go through the keeper, and where the engine anchors
// natively (Chrome) the keeper watches nothing, so no change is corrected
// twice. The pane's width hold (lib/widthHold.ts) has its own tests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor, type RenderResult } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { ReviewPayload, SessionPayload } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";

import { conversationFind } from "../lib/conversationFind.ts";
import type { PlaceBlockOptions } from "../lib/placeKeeper.ts";
import { notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeConversationComment,
  makeReview,
  makeSession,
  makeTimelineReview,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { ConversationPane } from "./ConversationPane.tsx";
import { WebOriginContext } from "../queries/auth.ts";
import { PrRevisionProvider } from "./PrRevisionProvider.tsx";

const keeperCalls = vi.hoisted(() => ({
  inSession: null as (() => boolean) | null,
  scrolls: [] as string[],
  revealed: [] as Element[],
  registered: new Map<Element, PlaceBlockOptions>(),
}));

vi.mock("../lib/placeKeeper.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/placeKeeper.ts")>();
  return {
    ...actual,
    createPlaceKeeper: (options: Parameters<typeof actual.createPlaceKeeper>[0]) => {
      const keeper = actual.createPlaceKeeper(options);
      keeperCalls.inSession = options.inSession;
      return {
        ...keeper,
        register: (element: Element, block: PlaceBlockOptions) => {
          keeperCalls.registered.set(element, block);
          keeper.register(element, block);
        },
        unregister: (element: Element) => {
          keeperCalls.registered.delete(element);
          keeper.unregister(element);
        },
        scrollPaneTo: (top: number) => {
          keeperCalls.scrolls.push(`to:${top}`);
          keeper.scrollPaneTo(top);
        },
        revealInPane: (element: Element, reveal?: ScrollIntoViewOptions) => {
          keeperCalls.revealed.push(element);
          keeper.revealInPane(element, reveal);
        },
      };
    },
  };
});

const holdCalls = vi.hoisted(() => ({ names: [] as string[], inSession: false }));

vi.mock("../lib/widthHold.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/widthHold.ts")>();
  const recording =
    (name: string, run: () => void): (() => void) =>
    () => {
      holdCalls.names.push(name);
      run();
    };
  const wrapped = new WeakMap<object, ReturnType<typeof actual.useWidthHold>>();
  return {
    ...actual,
    useWidthHold: (...args: Parameters<typeof actual.useWidthHold>) => {
      const hold = actual.useWidthHold(...args);
      const known = wrapped.get(hold);
      if (known) return known;
      const recorded = {
        ...hold,
        inSession: () => holdCalls.inSession || hold.inSession(),
        onScroll: recording("scroll", hold.onScroll),
        navigate: recording("navigate", hold.navigate),
        release: recording("release", hold.release),
      };
      wrapped.set(hold, recorded);
      return recorded;
    },
  };
});

// The Artifacts card reads discovery's list; here it renders nothing.
vi.mock("../queries/artifacts.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../queries/artifacts.ts")>()),
  useArtifactsNewest: () => ({ data: undefined }),
}));

const renderPane = (
  review: ReviewPayload = emptyReview,
  session: SessionPayload = makeSession(),
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), review);
  queryClient.setQueryData(reviewKey(fixtureRef), review);
  client.setQueryData(notesKey(fixtureRef, session.snapshotId ?? "unbound"), emptyNotes);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>
      <PrRevisionProvider>
        <WebOriginContext.Provider value="https://github.com">{children}</WebOriginContext.Provider>
      </PrRevisionProvider>
    </QueryClientProvider>
  );
  return render(<ConversationPane />, { wrapper });
};

const parts = (container: Element): Element[] => [
  ...container.querySelectorAll("[data-conversation-block]"),
];

const conversationReview = (): ReviewPayload =>
  makeReview({
    conversation: [
      makeConversationComment({ id: "IC_a", body: "first", createdAt: "2026-08-30T00:00:00Z" }),
      makeConversationComment({ id: "IC_b", body: "last", createdAt: "2026-08-30T04:00:00Z" }),
    ],
    timeline: [makeTimelineReview({ id: "PRR_mid", at: "2026-08-30T02:00:00Z", body: "" })],
  });

/** A ResizeObserver stand-in recording what it is asked to observe. */
const observed = new Set<Element>();
class RecordingResizeObserver {
  observe(target: Element): void {
    observed.add(target);
  }
  unobserve(target: Element): void {
    observed.delete(target);
  }
  disconnect(): void {}
}

const stubAnchoring = (native: boolean): void => {
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  vi.stubGlobal("CSS", {
    supports: (property: string, value?: string) =>
      native && property === "overflow-anchor" && value === "auto",
  });
};

describe("ConversationPane and its place keeper", () => {
  beforeEach(() => {
    resetUi({ booted: true });
    queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
    keeperCalls.scrolls.length = 0;
    keeperCalls.revealed.length = 0;
    keeperCalls.registered.clear();
    observed.clear();
    holdCalls.names.length = 0;
    holdCalls.inSession = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("registers every part of the conversation document as a block of the pane's keeper", () => {
    const { container } = renderPane(conversationReview());
    const found = parts(container);
    // Description, artifacts card (rendering nothing), two comments, one event, reply.
    expect(found).toHaveLength(6);
    for (const part of found) expect(keeperCalls.registered.get(part)?.kind).toBe("block");
    const overview = container.querySelector("[data-overview]");
    const unwrapped = [...(overview?.children ?? [])].filter(
      (child) => !child.hasAttribute("data-conversation-block"),
    );
    // Only the rule between the description and the timeline: it never changes height.
    expect(unwrapped).toHaveLength(1);
    expect(unwrapped[0]?.querySelector("hr")).not.toBeNull();
  });

  it("the conversation document is the parts' registered root block", () => {
    // A part arriving, leaving or being replaced above the reader is corrected only under a
    // block the keeper already knows (as the diff pane's DocumentRoot): with no registered
    // parent, a new part's first report is a baseline and a departure goes unplaced.
    const { container } = renderPane(conversationReview());
    const overview = container.querySelector("[data-overview]");
    if (!overview) throw new Error("no conversation document");
    expect(keeperCalls.registered.get(overview)?.kind).toBe("block");
    for (const part of parts(container)) {
      const parent = part.parentElement?.closest("[data-place-block]");
      expect(parent).toBe(overview);
    }
  });

  it("registers the timeline-error notice as a block when the timeline failed", () => {
    const { container } = renderPane(makeReview({ timelineError: "boom" }));
    const notice = container.querySelector('[data-overview] [role="alert"]');
    const part = notice?.closest("[data-conversation-block]");
    if (!part) throw new Error("the notice is not inside a conversation block");
    expect(keeperCalls.registered.get(part)?.kind).toBe("block");
  });

  it("restores a PR's remembered scroll through the pane's keeper", () => {
    const { container } = renderPane(conversationReview());
    const pane = container.querySelector<HTMLElement>("[data-conversation-pane]");
    if (!pane) throw new Error("no Conversation pane");
    const prA = useUi.getState().pr;
    if (!prA) throw new Error("the fixture has no PR");
    pane.scrollTop = 240;
    fireEvent.scroll(pane);
    act(() => useUi.setState({ pr: { ...prA, locator: `${prA.locator}-other` } }));
    act(() => useUi.setState({ pr: prA }));
    expect(keeperCalls.scrolls).toContain("to:0");
    expect(keeperCalls.scrolls.at(-1)).toBe("to:240");
  });

  it("a footnote jump in the description reveals through the pane's keeper", async () => {
    const base = makeSession();
    const session = { ...base, pr: base.pr && { ...base.pr, body: "see[^1]\n\n[^1]: note" } };
    const { container } = renderPane(emptyReview, session);
    const reference = await waitFor(() => {
      const anchor = container.querySelector<HTMLAnchorElement>('[data-overview] a[href^="#"]');
      if (!anchor) throw new Error("no footnote reference yet");
      return anchor;
    });
    fireEvent.click(reference);
    expect(keeperCalls.revealed).toHaveLength(1);
    expect(keeperCalls.revealed[0]?.id).toBeTruthy();
    // A width change just before must not pull the reader back from the note.
    expect(holdCalls.names.at(-1)).toBe("release");
  });

  it.each(["opening", "closing"])(
    "%s the find bar at the very top leaves the pane there through a resize",
    (change) => {
      vi.useFakeTimers();
      const observers: (() => void)[] = [];
      vi.stubGlobal(
        "ResizeObserver",
        class extends RecordingResizeObserver {
          constructor(report: () => void) {
            super();
            observers.push(report);
          }
        },
      );
      const find = (): Element | null => document.querySelector("[data-conversation-find]");
      let width = 400;
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
      const { container } = renderPane(conversationReview());
      const pane = container.querySelector<HTMLElement>("[data-conversation-pane]")!;
      pane.getBoundingClientRect = () => new DOMRect(0, 0, width, 600);
      // Not where another test's pane was left.
      pane.scrollTop = 0;
      fireEvent.scroll(pane);
      const text = document
        .createTreeWalker(container.querySelector("[data-overview] p")!, NodeFilter.SHOW_TEXT)
        .nextNode();
      Object.assign(document, {
        caretPositionFromPoint: () => ({ offsetNode: text, offset: 0 }),
      });
      vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, 10 + (find() ? 41 : 0) - pane.scrollTop, 10, 10),
      );
      const settle = (): void => act(() => void vi.advanceTimersByTime(200));
      const resizeTo = (next: number): void => {
        width = next;
        act(() => observers.forEach((report) => report()));
      };
      try {
        if (change === "closing") act(() => conversationFind.open());
        resizeTo(400);
        settle();
        act(() => (change === "opening" ? conversationFind.open() : conversationFind.close()));
        settle();
        resizeTo(300);
        expect(pane.scrollTop).toBe(0);
        // The line is held again from where it is now.
        pane.scrollTop = 7;
        resizeTo(350);
        expect(pane.scrollTop).toBe(0);
      } finally {
        act(() => conversationFind.close());
        Reflect.deleteProperty(document, "caretPositionFromPoint");
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    },
  );

  it("going to a find match ends a width hold, which would pull the reader back", async () => {
    vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 500, 10, 10));
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its length is read
      [new DOMRect(0, 500, 10, 10)] as unknown as DOMRectList,
    );
    try {
      renderPane(conversationReview());
      act(() => conversationFind.open());
      holdCalls.names.length = 0;
      act(() => conversationFind.typed(plainQuery("last")));
      await waitFor(() => expect(conversationFind.getSnapshot().current).toBe(0));
      expect(holdCalls.names).toEqual(["release"]);
    } finally {
      act(() => {
        conversationFind.typed(plainQuery(""));
        conversationFind.close();
      });
      vi.restoreAllMocks();
    }
  });

  it("watches every block where the engine has no scroll anchoring", () => {
    stubAnchoring(false);
    const { container } = renderPane(conversationReview());
    const found = parts(container);
    expect(found.length).toBeGreaterThan(0);
    for (const part of found) expect(observed.has(part)).toBe(true);
  });

  it("the keeper watches nothing where the engine anchors natively", () => {
    stubAnchoring(true);
    const { container } = renderPane(conversationReview());
    expect(parts(container).length).toBeGreaterThan(0);
    // Only the width hold's: the pane and its document.
    expect([...observed]).toEqual([
      container.querySelector("[data-conversation-pane]"),
      container.querySelector("[data-overview]"),
    ]);
  });

  it("the keeper stands aside while the width hold has the line", () => {
    renderPane(conversationReview());
    expect(keeperCalls.inSession?.()).toBe(false);
    holdCalls.inSession = true;
    expect(keeperCalls.inSession?.()).toBe(true);
  });

  it("the width hold hears every scroll, and of another PR's conversation", () => {
    const { container } = renderPane(conversationReview());
    const pane = container.querySelector<HTMLElement>("[data-conversation-pane]");
    if (!pane) throw new Error("no Conversation pane");
    holdCalls.names.length = 0;
    fireEvent.scroll(pane);
    expect(holdCalls.names).toEqual(["scroll"]);
    const pr = useUi.getState().pr;
    if (!pr) throw new Error("the fixture has no PR");
    act(() => useUi.setState({ pr: { ...pr, locator: `${pr.locator}-other` } }));
    expect(holdCalls.names).toContain("navigate");
  });
});
