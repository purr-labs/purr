// A page on which a walkthrough is written: a purr that answers the AI routes, with the stops a
// test gives it when it likes, laid out as the server does.
import { earlierOf, newsStopOf, walkthroughIdOf } from "@purr/api-types";
import type {
  AiPart,
  AiConversation,
  SessionPayload,
  Walkthrough,
  WalkthroughPayload,
  WalkStop,
} from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { vi } from "vitest";

import { DiffPane } from "../components/DiffPane.tsx";
import { Sidebar } from "../components/Sidebar.tsx";
import { GuideBar } from "../components/walk/GuideBar.tsx";
import { WalkHeader } from "../components/walk/WalkHeader.tsx";
import { WalkNotice } from "../components/walk/WalkNotice.tsx";
import { sameScope } from "../lib/scope.ts";
import { AiReadyContext, rereadAiConversations, useAiProvider } from "../queries/ai.ts";
import { queryClient } from "../queryClient.ts";
import type { UiState } from "../store.ts";
import { fakeAiServer, type FakeAiServer } from "./aiFixtures.ts";
import { fixtureRef, resetUi } from "./fixtures.tsx";
import { makeWalkthrough } from "./walkFixtures.ts";
import { walkSettled, walkWorld, WALK_REVS, type WalkWorld } from "./walkWorld.tsx";

/** What a test says of a walkthrough; the rest is as its conversation has it. */
type Shown = Pick<Walkthrough, "parts" | "last"> & Partial<Pick<Walkthrough, "push" | "isOlder">>;

type Runs = Readonly<Record<string, readonly string[]>>;

export interface WritingWorld extends WalkWorld {
  readonly ai: FakeAiServer;
  /** The conversations of walkthroughs, the last used last. */
  readonly written: () => AiConversation[];
  /** Has the last one, or `id`, bring what makes the walkthrough this. */
  readonly brings: (walk: Shown, id?: string) => Promise<void>;
  /** Has the last one, or `id`, be this, as another window or a push made it, and read again. */
  readonly becomes: (walk: Shown | null, id?: string) => Promise<void>;
  /** Another window has one written about `subject`, and all of it when nothing is said. */
  readonly beginsElsewhere: (walk?: Shown, subject?: unknown) => Promise<string>;
  /** Another window deletes the conversations `ids`. */
  readonly deletedElsewhere: (...ids: string[]) => Promise<void>;
  /**
   * From now on the walkthrough cannot be read, for this reason, or only the one that `of` begins;
   * with null all can again.
   */
  readonly unreadable: (why: { error: string; code?: string } | null, of?: string) => void;
  /** What another window did is read: `rereadAiConversations`, as purr's event has it. */
  readonly heard: () => Promise<void>;
  /** Ends its turn. */
  readonly ends: (
    outcome: Extract<AiConversation["last"], string>,
    ...before: AiPart[]
  ) => Promise<void>;
}

const Ready = ({ children }: { children: ReactNode }): ReactNode => (
  <AiReadyContext value={useAiProvider().data?.provider != null}>{children}</AiReadyContext>
);

const idOf = ({ id }: WalkStop): string => id;

/** `last` with the lines of New among those that no stop has, after the ones that were there. */
const unplaced = (last: readonly WalkStop[]): WalkStop[] => {
  const files = last
    .filter(({ kind }) => kind === "new" || kind === "unplaced")
    .toSorted((one, other) => other.kind.localeCompare(one.kind))
    .flatMap((stop) => stop.files);
  const stop = { id: "unplaced", kind: "unplaced", title: "Unplaced changes", files } as const;
  return [
    ...(files.length === 0 ? [] : [stop]),
    ...last.filter(({ kind }) => kind !== "new" && kind !== "unplaced"),
  ];
};

export const writingWorld = (
  files: Runs,
  over: { session?: Partial<SessionPayload> } = {},
): WritingWorld => {
  const world = walkWorld(makeWalkthrough([], { revs: WALK_REVS }), files, over);
  queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[4] === "walkthrough" });
  const page = globalThis.fetch;
  const ai = fakeAiServer();
  const asked = globalThis.fetch;
  const walks = new Map<string, Shown>();
  const written = (): AiConversation[] =>
    ai.conversations.filter(({ feature }) => feature === "walkthrough");

  /** What a conversation shows: before its own first stop, what it goes on from. */
  const shownIn = (one: AiConversation): Shown | undefined =>
    [one.id, ...earlierOf(one).toReversed()].map((id) => walks.get(id)).find(Boolean);

  /** What `one` shows by now. What a push brought has no stop of its own once it is being told. */
  const laidOut = (one: AiConversation): Shown => {
    const { parts, last, ...shown } = shownIn(one)!;
    const line = [...earlierOf(one), one.id];
    const has = (id: string, stop: WalkStop): boolean =>
      walks.get(id)?.parts.some(({ stops }) => stops.map(idOf).includes(stop.id)) === true;
    /** With where its lines were before the conversation that told it. */
    const told = (stop: WalkStop): WalkStop => {
      const before = line.slice(
        0,
        line.findIndex((id) => has(id, stop)),
      );
      if (before.length === 0) return stop;
      const untold = before.slice(before.findLastIndex((id) => walks.has(id)));
      const news = line[before.length] === one.id ? { isNew: true as const } : {};
      return { ...stop, ...news, wasIn: untold.map(newsStopOf) };
    };
    const its = parts.map((part) => ({ ...part, stops: part.stops.map(told) }));
    if (!walks.has(one.id)) return { ...shown, parts: its, last: unplaced(last), push: null };
    const named = last.map((stop) =>
      stop.kind === "new" ? { ...stop, id: newsStopOf(one.id) } : stop,
    );
    return { ...shown, parts: its, last: named };
  };

  const read = (url: string): WalkthroughPayload => {
    const query = new URL(url, "http://purr").searchParams;
    const its = written()
      .filter(({ scope }) => sameScope(scope, query.get("scope")))
      .toReversed();
    const last = its.filter(({ id }) => !its.some((other) => earlierOf(other).includes(id)));
    const held = last.filter((one) => walkthroughIdOf(one) === query.get("of"));
    const one = [...held, ...last].find((other) => shownIn(other) !== undefined);
    return {
      revs: WALK_REVS,
      walkthrough:
        one === undefined
          ? null
          : makeWalkthrough(laidOut(one).parts, {
              ...laidOut(one),
              conversation: one.id,
              id: walkthroughIdOf(one),
              revs: WALK_REVS,
              ...(one.last === null ? { isWriting: true } : {}),
            }),
    };
  };
  let failure: { error: string; code?: string } | null = null;
  let failing: string | undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (input.includes("/ai/walkthrough")) {
        return Promise.resolve(
          failure === null || (failing !== undefined && !input.includes(`of=${failing}`))
            ? Response.json(read(input))
            : Response.json(failure, { status: failure.code === undefined ? 400 : 409 }),
        );
      }
      return input.includes("/ai/") ? asked(input, init) : page(input, init);
    }),
  );
  const last = (): string => written().at(-1)?.id ?? "";
  const heard = async (): Promise<void> => {
    await act(() => rereadAiConversations());
    await walkSettled();
  };
  return {
    ...world,
    ai,
    written,
    brings: async (walk, id = last()) => {
      walks.set(id, walk);
      act(() => ai.sendTo(id, { kind: "result", id: "r", type: "add_stop", version: 1, data: {} }));
      await walkSettled();
    },
    becomes: async (walk, id = last()) => {
      if (walk === null) walks.delete(id);
      else walks.set(id, walk);
      await heard();
    },
    beginsElsewhere: async (walk, subject = { about: "all" }) => {
      const body = JSON.stringify({ feature: "walkthrough", subject });
      await asked("/api/pr/x/ai/conversations", { method: "POST", body });
      if (walk !== undefined) walks.set(last(), walk);
      await heard();
      return last();
    },
    deletedElsewhere: async (...ids) => {
      ai.conversations = ai.conversations.filter(({ id }) => !ids.includes(id));
      await heard();
    },
    unreadable: (why, of) => {
      failure = why;
      failing = of;
    },
    heard,
    ends: async (outcome, ...before) => {
      act(() => ai.sendTo(last(), ...before, { kind: "end", outcome }));
      await walkSettled();
    },
  };
};

/** Opens the page of `writingWorld` on the files, with what is around them. */
export const showWritingPage = async (path: string, over: Partial<UiState> = {}): Promise<void> => {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    booted: true,
    routeSettled: true,
    dir: "",
    path,
    panels: { active: "main", panels: [{ id: "main", path, dir: "" }] },
    hideWhitespace: false,
    view: "unified",
    ...over,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <Ready>
        <Sidebar />
        <WalkHeader panelId="main" />
        <DiffPane panelId="main" />
        <GuideBar />
        <WalkNotice />
      </Ready>
    </QueryClientProvider>,
  );
  await walkSettled();
};

/** Opens the walkthrough's side of the sidebar, with a click. */
export const openWalkTab = async (): Promise<void> => {
  act(() => screen.getByRole("radio", { name: "Walkthrough" }).click());
  await walkSettled();
};
