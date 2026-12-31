// A page on which a walkthrough is written: a purr that answers the AI routes, with the stops a
// test gives it when it likes, laid out as the server does.
import type {
  AiPart,
  AiConversation,
  SessionPayload,
  Walkthrough,
  WalkthroughPayload,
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
import { AiReadyContext, useAiProvider } from "../queries/ai.ts";
import { queryClient } from "../queryClient.ts";
import type { UiState } from "../store.ts";
import { fakeAiServer, type FakeAiServer } from "./aiFixtures.ts";
import { fixtureRef, resetUi } from "./fixtures.tsx";
import { makeWalkthrough } from "./walkFixtures.ts";
import { walkSettled, walkWorld, WALK_REVS, type WalkWorld } from "./walkWorld.tsx";

type Runs = Readonly<Record<string, readonly string[]>>;

export interface WritingWorld extends WalkWorld {
  readonly ai: FakeAiServer;
  /** The conversations of walkthroughs, the last used last. */
  readonly written: () => AiConversation[];
  /** Has the last one, or `id`, bring what makes the walkthrough this. */
  readonly brings: (walk: Pick<Walkthrough, "parts" | "last">, id?: string) => Promise<void>;
  /** Ends its turn. */
  readonly ends: (
    outcome: Extract<AiConversation["last"], string>,
    ...before: AiPart[]
  ) => Promise<void>;
}

const Ready = ({ children }: { children: ReactNode }): ReactNode => (
  <AiReadyContext value={useAiProvider().data?.provider != null}>{children}</AiReadyContext>
);

export const writingWorld = (
  files: Runs,
  over: { session?: Partial<SessionPayload> } = {},
): WritingWorld => {
  const world = walkWorld(makeWalkthrough([], { revs: WALK_REVS }), files, over);
  queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[4] === "walkthrough" });
  const page = globalThis.fetch;
  const ai = fakeAiServer();
  const asked = globalThis.fetch;
  const walks = new Map<string, Pick<Walkthrough, "parts" | "last">>();
  const written = (): AiConversation[] =>
    ai.conversations.filter(({ feature }) => feature === "walkthrough");

  const read = (url: string): WalkthroughPayload => {
    const query = new URL(url, "http://purr").searchParams;
    const its = written()
      .filter(({ scope }) => sameScope(scope, query.get("scope")))
      .toReversed();
    const held = its.filter(({ id }) => id === query.get("of"));
    const one = [...held, ...its].find(({ id }) => walks.has(id));
    return {
      revs: WALK_REVS,
      walkthrough:
        one === undefined
          ? null
          : makeWalkthrough(walks.get(one.id)!.parts, {
              ...walks.get(one.id)!,
              conversation: one.id,
              revs: WALK_REVS,
              ...(one.last === null ? { isWriting: true } : {}),
            }),
    };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (input.includes("/ai/walkthrough")) return Promise.resolve(Response.json(read(input)));
      return input.includes("/ai/") ? asked(input, init) : page(input, init);
    }),
  );
  const last = (): string => written().at(-1)?.id ?? "";
  return {
    ...world,
    ai,
    written,
    brings: async (walk, id = last()) => {
      walks.set(id, walk);
      act(() => ai.sendTo(id, { kind: "result", id: "r", type: "add_stop", version: 1, data: {} }));
      await walkSettled();
    },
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
