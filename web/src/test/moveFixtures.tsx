/**
 * Shared fixture for DiffPane tests of a same-file move: a file whose old lines 10–12 move to new
 * lines 40–42, rendered through the real DiffPane with the moves query filled in. Cells are found
 * by their data attributes, never by class.
 */
import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import type {
  CheckAnnotationsPayload,
  CodeMove,
  DiffFile,
  DiffLine,
  ReviewPayload,
  SessionPayload,
} from "@purr/api-types";
import {
  checkAnnotationsKey,
  diffKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import type { UiState } from "../store.ts";
import { DiffPane } from "../components/DiffPane.tsx";
import { diffAt, emptyNotes, emptyReview, fixtureRef, makeSession, resetUi } from "./fixtures.tsx";

export const MOVE_FIXTURE_PATH = "src/widget.ts";

const line = (
  type: DiffLine["type"],
  oldNumber: number | null,
  newNumber: number | null,
  text: string,
): DiffLine => ({ type, oldNumber, newNumber, text });

/** Old 10–12 deleted in the first hunk; new 40–42 added in the second, after an unmoved add at 39. */
export const moveDiffFile: DiffFile = {
  oldPath: MOVE_FIXTURE_PATH,
  oldBlob: null,
  newBlob: null,
  path: MOVE_FIXTURE_PATH,
  displayPath: MOVE_FIXTURE_PATH,
  status: "modified",
  binary: false,
  additions: 4,
  deletions: 3,
  hunks: [
    {
      header: "@@ -9,5 +9,2 @@",
      oldStart: 9,
      newStart: 9,
      lines: [
        line("context", 9, 9, "before();"),
        line("del", 10, null, "function moved() {"),
        line("del", 11, null, "  return 1;"),
        line("del", 12, null, "}"),
        line("context", 13, 10, "after();"),
      ],
    },
    {
      header: "@@ -39,2 +38,6 @@",
      oldStart: 39,
      newStart: 38,
      lines: [
        line("context", 39, 38, "tail();"),
        line("add", null, 39, "// unmoved addition"),
        line("add", null, 40, "function moved() {"),
        line("add", null, 41, "  return 1;"),
        line("add", null, 42, "}"),
      ],
    },
  ],
};

/** The move `moveDiffFile` holds: old 10–12 → new 40–42, in the same file. */
export const sameFileMove: CodeMove = {
  id: "m-frame",
  kind: "exact",
  source: { path: MOVE_FIXTURE_PATH, startLine: 10, endLine: 12 },
  target: { path: MOVE_FIXTURE_PATH, startLine: 40, endLine: 42 },
};

/**
 * Renders `<DiffPane />` on `file` (`moveDiffFile` by default, at its path) in `view`, with
 * `moves` as the scope's moves; `ui` overrides more of the store (wrap, the blame gutter), and
 * `annotations` (shown) are the scope's CI check annotations.
 * `client` holds the pane's queries, so a test can deliver moves late with `setMovesFor`.
 */
export const renderDiffPaneWithMoves = (
  moves: CodeMove[] = [sameFileMove],
  view: "unified" | "split" = "unified",
  {
    file = moveDiffFile,
    session = makeSession(),
    review = emptyReview,
    ui = {},
    annotations,
  }: {
    file?: DiffFile;
    session?: SessionPayload;
    review?: ReviewPayload;
    ui?: Partial<Pick<UiState, "wrap" | "blameGutterOpen">>;
    annotations?: CheckAnnotationsPayload;
  } = {},
): RenderResult & { client: QueryClient } => {
  const path = file.path ?? MOVE_FIXTURE_PATH;
  // The blame gutter persists across tests, so it is closed unless asked for.
  resetUi({
    scope: "head",
    path,
    hideWhitespace: false,
    booted: true,
    view,
    blameGutterOpen: false,
    ...(annotations ? { pr: fixtureRef, routeSettled: true, showCiAnnotations: true } : {}),
    ...ui,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  for (const c of [client, queryClient]) {
    c.setQueryData(sessionKey(fixtureRef), session);
    c.setQueryData(reviewKey(fixtureRef), review);
    c.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  }
  setMovesFor(client, moves, session);
  if (annotations)
    client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), annotations);
  client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
    moves: [],
    pending: false,
    incomplete: false,
  });
  client.setQueryData(
    diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", path, 3, false),
    diffAt(client, "head", {
      files: [file],
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
    }),
  );
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Object.assign(render(<DiffPane />, { wrapper }), { client });
};

/** Answers the scope's move index with `moves` (as when it arrives after the diff). */
export const setMovesFor = (
  client: QueryClient,
  moves: CodeMove[],
  session: SessionPayload = makeSession(),
): void => {
  client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
    base: session.base,
    head: session.head,
    moves,
    limited: false,
    complete: true,
    skippedFiles: 0,
    skippedPaths: [],
  });
};

/** The first gutter (number) cell of `side`'s line `n`: the cell carrying its `data-line-key`. */
export const numCellAt = (
  side: "LEFT" | "RIGHT",
  n: number,
  root: ParentNode = document,
): Element => {
  const cell = root.querySelector(`[data-line-key="${side}:${n}"]`);
  if (!cell) throw new Error(`no gutter cell for ${side}:${n}`);
  return cell;
};

/** Every gutter cell of the row holding `side`'s line `n` (unified rows have two). */
export const numCellsOfRow = (side: "LEFT" | "RIGHT", n: number): Element[] => [
  ...numCellAt(side, n).closest("tr")!.querySelectorAll("[data-line-key]"),
];

/** The code cell of `side`'s line `n`: split's code cell of that side, or unified's row's one. */
export const codeCellAt = (side: "LEFT" | "RIGHT", n: number): Element => {
  const row = numCellAt(side, n).closest("tr")!;
  const cell =
    row.querySelector(`[data-code-cell][data-side="${side}"]`) ??
    row.querySelector("[data-code-cell]");
  if (!cell) throw new Error(`no code cell for ${side}:${n}`);
  return cell;
};

/**
 * Whether hover pairing currently lights `el`: the pane's hover rule (useMoveHoverPairing) gives it
 * `--move-hover: 1`, which diff-canvas.css draws the hovered state from. jsdom cascades `<style>`
 * rules into getComputedStyle, so this reads the real rule rather than a hook-internal mark.
 */
export const isMoveHovered = (el: Element): boolean =>
  getComputedStyle(el).getPropertyValue("--move-hover").trim() === "1";
