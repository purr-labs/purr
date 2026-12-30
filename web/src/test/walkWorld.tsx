// A page with a walkthrough on it, and a server that keeps the marks: the sidebar, the header, the
// diff and the bar, each as the app has them.
import type {
  ChangedSinceReviewEntry,
  FileView,
  MarkChange,
  MarksPayload,
  ReviewPayload,
  SessionPayload,
  WhitespaceMode,
  Walkthrough,
} from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";

import { resetActionLatches } from "../actions.ts";
import { incarnationOf } from "../api.ts";
import { DiffPane } from "../components/DiffPane.tsx";
import { Sidebar } from "../components/Sidebar.tsx";
import { GuideBar } from "../components/walk/GuideBar.tsx";
import { BesideArea } from "../components/walk/WalkBeside.tsx";
import { WalkHeader } from "../components/walk/WalkHeader.tsx";
import { WalkProvider } from "../components/walk/WalkProvider.tsx";
import { activePanelStop } from "../lib/panels.ts";
import { resetNav } from "../navTransaction.ts";
import { diffKey, marksKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { aiWalkthroughKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { useUi, type UiState } from "../store.ts";
import { openedByPurr } from "./aiFixtures.ts";
import { bootApp } from "./appHarness.tsx";
import { diffOf, fileRows, hunksAt } from "./diffRows.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeCommit,
  makeFile,
  makeSession,
  resetUi,
  seedSession,
} from "./fixtures.tsx";

export const WALK_REVS = { left: "base-sha", right: "head-sha" };

type Runs = Readonly<Record<string, readonly string[]>>;

interface Lines {
  oldLines: number[];
  newLines: number[];
}

export interface WalkWorld {
  /** What is marked on the server, by path; `true` for a file checked whole. */
  readonly marked: () => Record<string, true | Lines>;
  /** The writes, in their order: the paths that each one marked, or took back. */
  readonly writes: () => readonly { on: string[]; off: string[] }[];
  /** What each of them asked for, as it was sent. */
  readonly bodies: () => readonly WriteBody[];
  /** Another page checks files, or takes that back: this one is told, and is yet to be drawn. */
  readonly checkElsewhere: (paths: readonly string[], reviewed: boolean) => void;
  /** What is open since the last review is another list: this page is told, and is yet to be drawn. */
  readonly openElsewhere: (entries: ChangedSinceReviewEntry[]) => void;
  /** Holds what is on screen in its own app, instead of the parts of a page. */
  readonly client: typeof queryClient;
}

export interface WriteBody {
  path: string;
  commit?: string;
  scope?: string;
  paths: string[];
  reviewed: boolean;
  changes: MarkChange[];
  names?: { path: string }[];
  files?: { path: string; reviewed: boolean }[];
  mode?: WhitespaceMode;
}

type Rows = ChangedSinceReviewEntry["groups"][number]["viewRows"];

/** `rows` without the lines that one of `changes` marks. */
const rowsLeft = (rows: Rows, changes: readonly MarkChange[]): Rows =>
  rows.flatMap(({ side, start, end }) => {
    const left: Rows = [];
    for (let line = start; line <= end; line++) {
      const isMarked = changes.some(
        (change) => change.side === side && change.start <= line && line <= change.end,
      );
      if (!isMarked) left.push({ side, start: line, end: line });
    }
    return left;
  });

/** Where the reader is: the stop and the file of the active panel. */
export const whereabouts = (): string => {
  const { panels, path } = useUi.getState();
  return `${activePanelStop(panels) ?? "files"} ${path ?? ""}`;
};

const changedIn = (runs: readonly string[]): Lines => {
  const rows = fileRows(runs);
  return {
    oldLines: rows.flatMap(({ type, oldNumber }) =>
      type === "del" && oldNumber !== null ? [oldNumber] : [],
    ),
    newLines: rows.flatMap(({ type, newNumber }) =>
      type === "add" && newNumber !== null ? [newNumber] : [],
    ),
  };
};

/** Seeds the page's reads and answers its writes, for `files` by their runs (`fileRows`). */
export const walkWorld = (
  walk: Walkthrough,
  files: Runs,
  over: {
    session?: Partial<SessionPayload>;
    review?: ReviewPayload;
    /** The walkthrough of one commit, whose oid is its right side: of files without lines. */
    ofCommit?: Walkthrough;
    /** Every line of a file at a version, asked in a snapshot; null where that cannot be read. */
    linesAt?: (path: string, rev: string, snapshot: string | null) => string[] | null;
  } = {},
): WalkWorld => {
  openedByPurr();
  queryClient.clear();
  resetActionLatches();
  resetNav();
  const changed = new Map(Object.entries(files).map(([path, runs]) => [path, changedIn(runs)]));
  const covered = new Map<string, { oldLines: Set<number>; newLines: Set<number> }>();
  const checked = new Set<string>();
  const writes: { on: string[]; off: string[] }[] = [];
  const bodies: WriteBody[] = [];
  let revision = 1;
  let open = over.session?.summary?.changedSinceReview ?? [];

  const base = makeSession({ snapshotId: "snap-1", ...over.session });
  const viewOf = (path: string): FileView => {
    const { oldLines, newLines } = changed.get(path)!;
    const total = oldLines.length + newLines.length;
    const outstanding = open
      .filter((entry) => entry.headPath === path)
      .reduce((sum, { lines, renamedFrom, modeFrom }) => {
        const isRenamed = Boolean(renamedFrom) || Boolean(modeFrom);
        return sum + lines + (isRenamed ? 1 : 0);
      }, 0);
    const own = covered.get(path);
    const done = checked.has(path) ? total : (own?.oldLines.size ?? 0) + (own?.newLines.size ?? 0);
    const given = over.session?.headFiles?.find((file) => file.path === path);
    return {
      ...(given ?? makeFile(path)),
      additions: newLines.length,
      deletions: oldLines.length,
      lineless: total === 0 ? true : undefined,
      reviewed: outstanding === 0 && (checked.has(path) || (total > 0 && done === total)),
      coverage: { covered: done, total, ...(outstanding > 0 ? { outstanding } : {}) },
    };
  };
  const { ofCommit } = over;
  const checkedInCommit = new Set<string>();
  const commitFiles = (): FileView[] =>
    [...new Set(ofCommit?.parts.flatMap(({ stops }) => stops.flatMap(({ files: its }) => its)))]
      .map(({ path }) => path)
      .map((path) => ({
        ...makeFile(path),
        additions: 0,
        deletions: 0,
        lineless: true,
        reviewed: checkedInCommit.has(path),
        coverage: { covered: 0, total: 0 },
      }));
  const session = (): SessionPayload => ({
    ...base,
    ...(ofCommit === undefined
      ? {}
      : {
          commits: [
            makeCommit({
              baseline: over.session?.commits?.[0]?.baseline ?? "exact",
              oid: ofCommit.revs.right,
              left: ofCommit.revs.left,
              files: commitFiles(),
            }),
          ],
        }),
    headFiles: Object.keys(files).map(viewOf),
    summary: { ...base.summary, changedSinceReview: open },
    stamp: { epoch: 1, revision },
  });
  const marksOf = (mode: WhitespaceMode): MarksPayload => ({
    ...emptyMarks,
    base: WALK_REVS.left,
    head: WALK_REVS.right,
    mode,
    stamp: { epoch: 1, revision },
    coverage: Object.fromEntries(
      [...covered].map(([path, { oldLines, newLines }]) => [
        path,
        {
          oldLines: [...oldLines].toSorted((a, b) => a - b),
          newLines: [...newLines].toSorted((a, b) => a - b),
        },
      ]),
    ),
  });

  const check = (path: string, reviewed: boolean): void => {
    const { oldLines, newLines } = changed.get(path)!;
    if (reviewed) checked.add(path);
    else checked.delete(path);
    // A check is of all that is there, also of what a push did to it.
    if (reviewed) open = open.filter(({ headPath }) => headPath !== path);
    covered.set(path, {
      oldLines: new Set(reviewed ? oldLines : []),
      newLines: new Set(reviewed ? newLines : []),
    });
  };
  const mark = ({ path, side, start, end, on }: MarkChange): void => {
    const own = covered.get(path) ?? { oldLines: new Set<number>(), newLines: new Set<number>() };
    covered.set(path, own);
    if (!on) checked.delete(path);
    const key = side === "LEFT" ? "oldLines" : "newLines";
    for (const line of changed.get(path)![key]) {
      if (line < start || line > end) continue;
      if (on) own[key].add(line);
      else own[key].delete(line);
    }
  };
  const answer = (paths: readonly string[], ws: WhitespaceMode): Response => {
    revision++;
    const { headFiles } = session();
    const written = headFiles.filter(({ path }) => paths.includes(path));
    const inCommit = commitFiles().filter(({ path }) => paths.includes(path));
    return Response.json({
      ...marksOf(ws),
      files: written,
      reviewed: written[0]?.reviewed,
      headChanged: false,
      blocked: [],
      removedLines: 0,
      syncPaths: [],
      views: [
        ...written.map((file) => ({ ...file, scope: "head" })),
        ...inCommit.map((file) => ({ ...file, scope: ofCommit!.revs.right })),
      ].map(({ scope, path, reviewed, coverage }) => ({ scope, path, reviewed, coverage })),
      summary: {
        ...base.summary,
        changedSinceReview: open,
        total: headFiles.length,
        reviewed: headFiles.filter((file) => file.reviewed).length,
      },
      transactionId: `tx${String(revision)}`,
      committed: 1,
      at: revision,
      epoch: 1,
      undoTop: null,
      identities: {},
      mode: ws,
    });
  };

  const write = (url: string, body: WriteBody): Response | null => {
    const mode = body.mode ?? "shown";
    const verdicts = url.includes("/marks/batch")
      ? (body.files ?? [])
      : /\/reviewed\/bulk(\?|$)/.test(url)
        ? body.paths.map((path) => ({ path, reviewed: body.reviewed }))
        : /\/reviewed(\?|$)/.test(url)
          ? [{ path: body.path, reviewed: body.reviewed }]
          : null;
    if (verdicts === null) return null;
    const changes = url.includes("/marks/batch") ? body.changes : [];
    for (const { path, reviewed } of verdicts) {
      if (body.commit === undefined || body.commit === "head") check(path, reviewed);
      else if (reviewed) checkedInCommit.add(path);
      else checkedInCommit.delete(path);
    }
    const seen = body.names?.map(({ path }) => path) ?? [];
    open = open.map(({ renamedFrom, modeFrom, ...entry }) =>
      entry.headPath !== null && seen.includes(entry.headPath)
        ? entry
        : { ...entry, renamedFrom, modeFrom },
    );
    if (body.scope?.startsWith("since:") === true) {
      // Lines of a version reviewed before: what a push did to those that are named is seen now.
      open = open.map((entry) => {
        const groups = entry.groups.map((group) => {
          const its = changes.filter(({ path }) => path === group.viewPath);
          return group.since === body.scope
            ? { ...group, viewRows: rowsLeft(group.viewRows, its) }
            : group;
        });
        const count = (of: typeof groups): number =>
          of
            .flatMap(({ viewRows }) => viewRows)
            .reduce((n, { start, end }) => n + end - start + 1, 0);
        return {
          ...entry,
          lines: entry.lines - count(entry.groups) + count(groups),
          groups: groups.filter(
            ({ viewPath, viewRows }) => viewPath === null || viewRows.length > 0,
          ),
        };
      });
    } else {
      for (const change of changes) mark(change);
    }
    open = open.filter(
      ({ groups, renamedFrom, modeFrom }) =>
        groups.length > 0 || Boolean(renamedFrom) || Boolean(modeFrom),
    );
    bodies.push(body);
    const all = [...verdicts.map((one) => ({ path: one.path, on: one.reviewed })), ...changes];
    const named = (on: boolean): string[] => [
      ...new Set(all.filter((one) => one.on === on).map(({ path }) => path)),
    ];
    writes.push({ on: named(true), off: named(false) });
    return answer([...named(true), ...named(false), ...seen], mode);
  };

  seedSession(queryClient, fixtureRef, session());
  queryClient.setQueryData(reviewKey(fixtureRef), over.review ?? emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "snap-1"), emptyNotes);
  for (const ws of ["shown", "hidden"] as const) {
    // As the server's pick, and by its name for a reader who is in it.
    for (const of of [null, walk.id]) {
      queryClient.setQueryData(
        aiWalkthroughKey(fixtureRef, incarnationOf(session()), "snap-1", "head", ws, of),
        { revs: walk.revs, walkthrough: walk },
      );
    }
    queryClient.setQueryData(marksKey(fixtureRef, "snap-1", "head", ws), marksOf(ws));
    for (const [path, runs] of Object.entries(files)) {
      const hunks = hunksAt(fileRows(runs, ws), 3);
      const key = diffKey(fixtureRef, "snap-1", "head", path, 3, ws === "hidden");
      queryClient.setQueryData(key, diffOf(path, hunks, ws === "hidden" ? { whitespace: ws } : {}));
    }
  }
  if (ofCommit !== undefined) {
    const oid = ofCommit.revs.right;
    queryClient.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session()), "snap-1", oid, "shown"),
      { revs: ofCommit.revs, walkthrough: ofCommit },
    );
    queryClient.setQueryData(marksKey(fixtureRef, "snap-1", oid, "shown"), {
      ...marksOf("shown"),
      base: ofCommit.revs.left,
      head: oid,
      coverage: {},
    });
    for (const { path } of commitFiles()) {
      const diff = { ...diffOf(path, []), revs: ofCommit.revs };
      queryClient.setQueryData(diffKey(fixtureRef, "snap-1", oid, path, 3, false), diff);
    }
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
        const answered = write(input, JSON.parse(init.body) as WriteBody);
        if (answered !== null) return Promise.resolve(answered);
      }
      if (/\/marks\?/.test(input)) return Promise.resolve(Response.json(marksOf("shown")));
      if (/\/session(\?|$)/.test(input)) return Promise.resolve(Response.json(session()));
      if (over.linesAt && /\/lines\?/.test(input)) {
        const asked = new URL(input, "http://purr.test").searchParams;
        const [path, rev] = [asked.get("path")!, asked.get("rev")!];
        const [from, to] = [Number(asked.get("from")), Number(asked.get("to"))];
        const lines = over.linesAt(path, rev, asked.get("snapshot"))?.slice(from - 1, to);
        return Promise.resolve(
          lines === undefined
            ? Response.json({ error: "gone" }, { status: 410 })
            : Response.json({ path, rev, from, to: from + lines.length - 1, lines }),
        );
      }
      // Nothing else is needed: a read that stays open.
      return new Promise<Response>(() => {});
    }),
  );
  return {
    client: queryClient,
    writes: () => writes,
    bodies: () => bodies,
    checkElsewhere: (paths, reviewed) => {
      for (const path of paths) check(path, reviewed);
      revision++;
      seedSession(queryClient, fixtureRef, session());
      queryClient.setQueryData(marksKey(fixtureRef, "snap-1", "head", "shown"), marksOf("shown"));
    },
    openElsewhere: (entries) => {
      open = entries;
      revision++;
      seedSession(queryClient, fixtureRef, session());
    },
    marked: () =>
      Object.fromEntries(
        [...covered]
          .filter(([, { oldLines, newLines }]) => oldLines.size + newLines.size > 0)
          .map(([path, { oldLines, newLines }]) => [
            path,
            {
              oldLines: [...oldLines].toSorted((a, b) => a - b),
              newLines: [...newLines].toSorted((a, b) => a - b),
            },
          ]),
      ),
  };
};

/** Opens the page of `world` on all files, or as `over` has it. */
export const showWalkPage = (
  path: string,
  over: Partial<UiState> = {},
): ReturnType<typeof render> => {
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
  return render(
    <QueryClientProvider client={queryClient}>
      <WalkProvider>
        <Sidebar />
        <WalkHeader panelId="main" />
        <BesideArea panelId="main">
          <DiffPane panelId="main" />
        </BesideArea>
        <GuideBar />
      </WalkProvider>
    </QueryClientProvider>,
  );
};

/** Until what was asked for has answered, and the jumps it caused have landed. */
export const walkSettled = async (): Promise<void> => {
  for (let turn = 0; turn < 6; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
};

/** The whole app on `walk`, with its keys, at the first step. */
export const bootWalkApp = async (...world: Parameters<typeof walkWorld>): Promise<WalkWorld> => {
  const made = walkWorld(...world);
  await bootApp(
    queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef)),
    undefined,
    queryClient,
  );
  fireEvent.click(await screen.findByRole("radio", { name: "Walkthrough" }));
  await walkSettled();
  return made;
};
