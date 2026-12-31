import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
  useLayoutEffect,
} from "react";
import type {
  ChangedSinceReviewEntry,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResponse,
  MovedSinceReview,
  SessionPayload,
} from "@purr/api-types";

import {
  markChangedSinceReviewed,
  markRenameReviewed,
  openChangedSince,
  openChangedSinceHead,
  switchScope,
  viewFileAtCommit,
} from "../actions.ts";
import { css, sva } from "styled-system/css";
import { carryOverLine } from "../lib/carryOver.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import {
  excerptsOf,
  fileOfGroup,
  hunksOfGroup,
  lineInRows,
  readyDiff,
  type Excerpt,
} from "../lib/stillOpen.ts";
import { usePlaceBlock } from "../lib/placeKeeper.ts";
import { usePress } from "../lib/usePress.ts";
import { walkStateIn } from "../lib/walkState.ts";
import { parseScope, sinceScopeOf, type SessionWithRanges } from "../lib/scope.ts";
import { isReviewLine } from "../lib/reviewProgress.ts";
import { isShared, type ShownStop } from "../lib/walkPart.ts";
import { ownerOf } from "../lib/walkPath.ts";
import {
  filesOfStop,
  isOfShownStop,
  isStopStillShown,
  NOT_OF_STOP,
  useDocumentStop,
} from "../shownStop.ts";
import { SNIPPET_CONTEXT, useMovedSinceReview, useScopeDiff, useSession } from "../queries.ts";
import {
  closeSinceNotice,
  isStillAt,
  openHelpTab,
  openSinceNotice,
  showAllSince,
  useUi,
  type SinceNoticeStop,
} from "../store.ts";
import { HStack } from "@/ui";
import { Button } from "../ui/Button/Button.tsx";
import { Popover } from "../ui/Popover/Popover.tsx";
import {
  isSaid,
  markExcerpt,
  saidOfExcerpt,
  showWhole,
  useWalkView,
  whyOff,
  noteExcerpts,
  type WalkView,
} from "../walk.ts";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import { formatLocation } from "./MoveMarkers.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { WalkStopContext } from "./WalkStop.tsx";

const sinceChipWrapClass = css({
  display: "inline-flex",
  paddingInlineStart: "3",
});

const sinceRecipe = sva({
  slots: [
    "chip",
    "popover",
    "list",
    "entry",
    "entryHead",
    "path",
    "status",
    "group",
    "groupHead",
    "renameRow",
    "movedRow",
    "snippet",
    "snippetCode",
    "actions",
    "note",
    "footer",
  ],
  base: {
    chip: {
      fontSize: "small",
      fontFamily: "[inherit]",
      lineHeight: "[inherit]",
      color: "yellow",
      background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
      borderWidth: "0",
      // oxlint-disable-next-line @pandacss/prefer-token -- 1px/5px padding preserves ChangedSinceNotice.module.css pill geometry
      paddingBlock: "[1px]",
      // oxlint-disable-next-line @pandacss/prefer-token -- 1px/5px padding preserves ChangedSinceNotice.module.css pill geometry
      paddingInline: "[5px]",
      borderRadius: "full",
      cursor: "pointer",
      display: "inline-flex",
      alignItems: "center",
      "&:focus-visible": {
        outline: "[2px solid {colors.accent}]",
        // oxlint-disable-next-line @pandacss/prefer-token -- 1px offset matches ChangedSinceNotice.module.css focus ring
        outlineOffset: "[1px]",
      },
    },
    popover: {
      background: "bg.raised",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline",
      borderRadius: "md",
      boxShadow: "pop",
      // oxlint-disable-next-line @pandacss/prefer-token -- 14px vertical padding preserves ChangedSinceNotice.module.css geometry
      paddingBlock: "[14px]",
      paddingInline: "6",
      width: "[560px]",
      maxWidth: "[calc(100vw - 32px)]",
      maxHeight: "[calc(100vh - var(--toolbar-h) - 24px)]",
      overflowY: "auto",
      overflowX: "hidden",
      boxSizing: "border-box",
      zIndex: "backdrop",
      fontSize: "caption",
      color: "text",
      display: "flex",
      flexDirection: "column",
      gap: "5",
    },
    list: {
      display: "flex",
      flexDirection: "column",
      gap: "5",
    },
    entry: {
      paddingBlock: "3",
      paddingInline: "4",
      borderRadius: "sm",
      display: "flex",
      flexDirection: "column",
      gap: "3",
      '&[aria-current="true"]': {
        background: "[color-mix(in srgb, {colors.accent} 8%, transparent)]",
      },
    },
    entryHead: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "baseline",
      gap: "4",
    },
    path: {
      fontFamily: "mono",
      fontWeight: "semibold",
      overflowWrap: "anywhere",
    },
    status: {
      color: "text.muted",
      flex: "none",
    },
    group: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
    },
    groupHead: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: "4",
    },
    renameRow: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: "4",
    },
    movedRow: {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: "4",
    },
    snippet: {
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    snippetCode: {
      overflowX: "auto",
    },
    actions: {
      display: "flex",
      justifyContent: "flex-end",
      alignItems: "center",
      gap: "4",
    },
    note: {
      color: "text.muted",
    },
    footer: {
      display: "flex",
      flexDirection: "column",
      alignItems: "flex-start",
      gap: "4",
      color: "text.muted",
    },
  },
  variants: {
    separated: {
      true: {
        footer: {
          // oxlint-disable-next-line @pandacss/prefer-token -- 10px top inset preserves ChangedSinceNotice.module.css geometry
          paddingTop: "[10px]",
          borderTopWidth: "1px",
          borderTopStyle: "solid",
          borderTopColor: "hairline.soft",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    separated: false,
  },
});

/** The most lines one snippet shows; Open shows the rest in the since view. */
const SNIPPET_MAX_LINES = 80;

type SinceGroupPayload = ChangedSinceReviewEntry["groups"][number];
type SinceRows = SinceGroupPayload["rows"];
type Commits = SessionPayload["commits"];

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

const unplacedSentence = (n: number): string =>
  n === 1
    ? "1 earlier review made before a force-push no longer matches any file in this PR"
    : `${n} earlier reviews made before a force-push no longer match any file in this PR`;

/**
 * `children` with the stop they were opened from, which says what in them can be marked. They are
 * gone once its panel shows something else, or while there is no walkthrough to say it.
 */
const FromStop = ({
  from,
  children,
}: {
  from: SinceNoticeStop | undefined;
  children: ReactNode;
}): ReactNode => (from === undefined ? children : <InStop from={from}>{children}</InStop>);

const InStop = ({ from, children }: { from: SinceNoticeStop; children: ReactNode }): ReactNode => {
  const { at } = useDocumentStop(from.stop);
  const isThere = useUi((state) => isStillAt(state, from));
  return at === null || !isThere ? null : (
    <WalkStopContext.Provider value={at}>{children}</WalkStopContext.Provider>
  );
};

/** Whether marking `path` as a file, by its name or its mode, marks nothing of other stops. */
const isFileOfStop = (at: ShownStop | null, path: string): boolean =>
  at === null ||
  (isStopStillShown(at) &&
    !isShared(at, path) &&
    filesOfStop(at).some((file) => file.path === path));

/**
 * Whether the changes among `lines`, up to the head `right`, are all lines of `at`. A removed one never
 * is: it was in an older version, which no stop is of. Nor is one that is no change of the PR, put
 * back as it was: no stop shows it as something to review.
 */
const isChangeOfStop = (
  at: ShownStop | null,
  path: string,
  lines: readonly DiffLine[],
  right: string,
): boolean => {
  if (at === null) return true;
  const changed = lines.filter((line) => isReviewLine(line));
  const added = changed.flatMap(({ type, newNumber: line }) =>
    type === "add" && line !== null
      ? [{ path, side: "RIGHT" as const, start: line, end: line, on: true }]
      : [],
  );
  const owner = ownerOf(at.walk, path);
  return (
    added.length === changed.length &&
    added.every(({ side, start }) => owner(side, start)?.id === at.stop.id) &&
    isOfShownStop(at, added, { left: at.walk.revs.left, right })
  );
};

/**
 * The changed-since-review chip and its panel (spec §5.8, §5.9, §7.3). In All
 * changes, when a later push took away reviewed lines, earlier reviews match
 * no file, or the review was carried across a rewrite (rebase carry-over spec
 * §6), a chip in the progress group opens the list of what stands out: each
 * file's snippets, with Mark reviewed and Open, and a footer saying what the
 * carry-over kept.
 */
export const ChangedSinceNotice = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope ?? "head");
  const notice = useUi((state) => state.sinceNotice);
  const session = useSession().data;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [compared, setCompared] = useState<{
    witness: MovedSinceReview;
    prKey: string | undefined;
    from: SinceNoticeStop | undefined;
  } | null>(null);
  const entries = session?.summary.changedSinceReview ?? [];
  const unplaced = session?.summary.unplacedReviews ?? 0;
  const carryOver = session?.summary.carryOver ?? null;
  const visible = scope === "head" && (entries.length > 0 || unplaced > 0 || carryOver !== null);
  const from = notice?.from;
  const hasLeftStop = useUi((state) => from !== undefined && !isStillAt(state, from));
  const open = visible && pr !== null && notice?.prKey === pr.locator && !hasLeftStop;
  const only = notice?.only ?? null;
  const matching =
    only === null
      ? entries
      : entries.filter((entry) => entry.headPath !== null && only.includes(entry.headPath));
  // A filter none of whose files has an entry any more shows everything,
  // for the rest of this open (spec §3.1).
  const filtered = only !== null && matching.length > 0;
  const shown = filtered ? matching : entries;
  const offerAll = filtered && shown.length < entries.length;
  const movedSinceQuery = useMovedSinceReview(pr, { enabled: visible });
  const isPending = movedSinceQuery.data?.pending ?? false;
  const isIncomplete = movedSinceQuery.data?.incomplete ?? false;
  const witnesses = movedSinceQuery.data?.moves ?? [];

  // The panel belongs to one PR's All changes, and to the stop it was opened
  // from: another PR, another scope or stop, or the last entry clearing
  // closes it.
  useEffect(() => {
    if (notice !== null && !open) closeSinceNotice();
  }, [notice, open]);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(closeSinceNotice);
  }, [open]);

  useEffect(() => {
    if (open && only !== null && matching.length === 0) showAllSince();
  }, [open, only, matching.length]);

  // So does a comparison opened from it: it does not come back with the stop.
  const isCompared = useUi(
    (state) =>
      compared !== null &&
      visible &&
      state.pr?.locator === compared.prKey &&
      (compared.from === undefined || isStillAt(state, compared.from)),
  );
  useEffect(() => {
    if (!isCompared) setCompared(null);
  }, [isCompared]);

  if (!visible || !session) return null;

  const lines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const carried = carryOver === null ? null : carryOverLine(carryOver);
  const renames = entries.filter((entry) => Boolean(entry.renamedFrom)).length;
  const modeChanges = entries.filter(
    (entry) => !entry.renamedFrom && Boolean(entry.modeFrom),
  ).length;
  let label = "Review carried over";
  let tip = carried ?? "";
  if (entries.length > 0) {
    label = `${entries.length} changed since review`;
    const parts: string[] = [];
    if (lines > 0) parts.push(plural(lines, "reviewed line", "reviewed lines"));
    if (renames > 0) parts.push(plural(renames, "rename", "renames"));
    if (modeChanges > 0) parts.push(plural(modeChanges, "mode change", "mode changes"));
    const list =
      parts.length === 1
        ? parts[0]!
        : parts.length === 2
          ? `${parts[0]!} and ${parts[1]!}`
          : `${parts[0]!}, ${parts[1]!} and ${parts[2]!}`;
    tip = `${list} changed since your review`;
  } else if (unplaced > 0) {
    label = plural(unplaced, "unplaced review", "unplaced reviews");
    tip = unplacedSentence(unplaced);
  }
  const since = sinceScopeOf(session);
  const classes = sinceRecipe({ separated: shown.length > 0 });

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) openSinceNotice();
        else closeSinceNotice();
      }}
      guardNested
      modal={false}
    >
      <span className={sinceChipWrapClass}>
        <Tooltip content={tip} suppressed={open}>
          <Popover.Trigger ref={triggerRef} type="button" tabIndex={0} className={classes.chip}>
            {label}
          </Popover.Trigger>
        </Tooltip>
      </span>
      {open && (
        <Popover.Portal>
          <Popover.Positioner
            anchor={triggerRef}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
          >
            <Popover.Popup
              role="dialog"
              aria-label="Changed since your review"
              className={classes.popover}
              finalFocus={triggerRef}
            >
              {shown.length > 0 && (
                <FromStop from={from}>
                  <div role="list" className={classes.list}>
                    {shown.map((entry) => (
                      <SinceEntry
                        key={entry.headPath ?? entry.path}
                        entry={entry}
                        commits={session.commits}
                        witnesses={witnesses}
                        onCompareWitness={(witness) =>
                          setCompared({ witness, prKey: pr?.locator, from })
                        }
                      />
                    ))}
                  </div>
                </FromStop>
              )}
              {(offerAll ||
                carried !== null ||
                unplaced > 0 ||
                since !== null ||
                isPending ||
                isIncomplete) && (
                <div className={classes.footer}>
                  {offerAll && (
                    <Button variant="ghost" onClick={showAllSince}>
                      Show all {entries.length}
                    </Button>
                  )}
                  {carried !== null && <div className={classes.note}>{carried}</div>}
                  {isPending && <div className={classes.note}>Looking for moved code…</div>}
                  {isIncomplete && (
                    <div className={classes.note}>Some reviews were not checked for moved code</div>
                  )}
                  {unplaced > 0 && <div className={classes.note}>{unplacedSentence(unplaced)}</div>}
                  {(since !== null || carried !== null) && (
                    <HStack gap="3">
                      {since !== null && (
                        <Button
                          variant="ghost"
                          onClick={() => {
                            closeSinceNotice();
                            switchScope(since);
                          }}
                        >
                          Since my review
                        </Button>
                      )}
                      {carried !== null && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            closeSinceNotice();
                            openHelpTab("guide");
                          }}
                        >
                          How carry-over works
                        </Button>
                      )}
                    </HStack>
                  )}
                </div>
              )}
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
      {compared !== null && isCompared && (
        <FromStop from={compared.from}>
          <MoveComparison
            witness={compared.witness}
            source={{ kind: "sinceReview", witness: compared.witness }}
            onClose={() => setCompared(null)}
          />
        </FromStop>
      )}
    </Popover.Root>
  );
};

/**
 * Entries as the panel lists them. `isPage`: on the page of a walkthrough that is about them, where
 * all that a mark covers is shown, and each can be marked by itself.
 */
export const SinceEntries = ({
  isPage = false,
  entries,
  commits,
}: {
  isPage?: boolean;
  entries: readonly ChangedSinceReviewEntry[];
  commits: Commits;
}): ReactNode => {
  const pr = useUi((state) => state.pr);
  const [compared, setCompared] = useState<MovedSinceReview | null>(null);
  const witnesses = useMovedSinceReview(pr, { enabled: true }).data?.moves ?? [];
  return (
    <div role="list">
      {entries.map((entry) => (
        <SinceEntry
          key={entry.headPath ?? entry.path}
          isPage={isPage}
          entry={entry}
          commits={commits}
          witnesses={witnesses}
          onCompareWitness={setCompared}
        />
      ))}
      {compared !== null && (
        <MoveComparison
          witness={compared}
          source={{ kind: "sinceReview", witness: compared }}
          onClose={() => setCompared(null)}
        />
      )}
    </div>
  );
};

const SinceEntry = ({
  isPage = false,
  entry,
  commits,
  witnesses,
  onCompareWitness,
}: {
  isPage?: boolean;
  entry: ChangedSinceReviewEntry;
  commits: Commits;
  witnesses: readonly MovedSinceReview[];
  onCompareWitness: (witness: MovedSinceReview) => void;
}): ReactNode => {
  const renamed = entry.headPath !== null && entry.headPath !== entry.path;
  const isSeenOnly = entry.lines === 0 && Boolean(entry.renamedFrom || entry.modeFrom);
  const statusText =
    entry.status === "removed"
      ? "removed at head"
      : isSeenOnly
        ? entry.renamedFrom
          ? "renamed since your review"
          : "mode changed since your review"
        : plural(entry.lines, "line no longer stands", "lines no longer stand");
  const headPath = entry.headPath ?? entry.path;
  const classes = sinceRecipe();
  const at = useContext(WalkStopContext);
  const canMark = (): boolean =>
    isPage ? at !== null && isStopStillShown(at) : isFileOfStop(at, headPath);
  const isMarkable = isPage ? at?.isCurrent === true : canMark();
  // What it is about can change under the hand.
  const { props, isAsSaid } = usePress(
    [headPath, entry.renamedFrom, entry.modeFrom, entry.headMode].join("\0"),
  );

  return (
    <div role="listitem" className={classes.entry}>
      <div className={classes.entryHead}>
        <span className={classes.path}>
          {renamed ? `${entry.path} → ${entry.headPath}` : entry.path}
        </span>
        <span className={classes.status}>{statusText}</span>
      </div>
      {(entry.renamedFrom || entry.modeFrom) && (
        <div className={classes.renameRow}>
          <span>
            {entry.renamedFrom && entry.modeFrom ? (
              <>
                Renamed from <code>{entry.renamedFrom}</code>, mode <code>{entry.modeFrom}</code> →{" "}
                <code>{entry.headMode}</code>
              </>
            ) : entry.modeFrom ? (
              <>
                Mode changed: <code>{entry.modeFrom}</code> → <code>{entry.headMode}</code>
              </>
            ) : (
              <>
                Renamed from <code>{entry.renamedFrom}</code>
              </>
            )}
          </span>
          <div className={classes.actions}>
            <Button
              variant="ghost"
              disabled={!isMarkable}
              title={isMarkable ? undefined : NOT_OF_STOP}
              {...props}
              onClick={() => {
                if (isAsSaid() && canMark()) void markRenameReviewed(headPath);
              }}
            >
              Mark reviewed
            </Button>
            <Button variant="ghost" onClick={() => openChangedSinceHead(headPath)}>
              Open
            </Button>
          </div>
        </div>
      )}
      {entry.groups.map((group) => (
        <SinceGroup
          key={`${group.since}:${group.viewPath ?? ""}`}
          isPage={isPage}
          group={group}
          headPath={entry.headPath}
          commits={commits}
          witnesses={witnesses}
          onCompareWitness={onCompareWitness}
        />
      ))}
    </div>
  );
};

const SinceGroup = ({
  isPage,
  group,
  headPath,
  commits,
  witnesses,
  onCompareWitness,
}: {
  isPage: boolean;
  group: SinceGroupPayload;
  /** The file's name now, which can be another than the one it was reviewed under. */
  headPath: string | null;
  commits: Commits;
  witnesses: readonly MovedSinceReview[];
  onCompareWitness: (witness: MovedSinceReview) => void;
}): ReactNode => {
  const classes = sinceRecipe();
  const session = useSession().data;
  const at = useContext(WalkStopContext);
  const viewPath = group.viewPath;
  const diff = useScopeDiff(group.since, viewPath ?? group.path);
  const parsed = parseScope(group.since);
  const oid = parsed?.kind === "since" ? parsed.oid : "";
  const short = commits.find((commit) => commit.oid === oid)?.short ?? oid.slice(0, 7);

  const movedWitness = witnesses.find((w) => {
    const groupR = parsed?.kind === "since" ? parsed.oid : group.since;
    if (w.reviewedAt !== groupR || w.source.path !== group.path) return false;
    return group.rows.some(
      (r) => r.side === "LEFT" && !(r.end < w.source.startLine || r.start > w.source.endLine),
    );
  });

  const movedRow = movedWitness ? (
    <div className={classes.movedRow}>
      <span>
        Moved to{" "}
        {movedWitness.target.path === group.path ? (
          formatLocation(movedWitness.target, group.path)
        ) : (
          <code>{formatLocation(movedWitness.target)}</code>
        )}
      </span>
      <Button variant="ghost" onClick={() => onCompareWitness(movedWitness)}>
        Compare
      </Button>
    </div>
  ) : null;

  if (viewPath === null) {
    // Gone lines are opened as they were reviewed, restored ones as they are now.
    const { side, start } = group.rows.find((row) => row.side === "LEFT") ?? group.rows[0]!;
    const openPath = side === "LEFT" ? group.path : (headPath ?? group.path);
    if (isPage) {
      return (
        <section className={classes.group} aria-label={`Reviewed at ${short}`}>
          <span>
            Reviewed at <code>{short}</code>
          </span>
          {movedRow}
          <div className={classes.note}>
            {side === "LEFT"
              ? "The lines you reviewed are gone, and no diff of today shows them"
              : "Lines you reviewed as removed are back, and no diff of today shows them"}
          </div>
          <div>
            <Button
              size="sm"
              onClick={() =>
                viewFileAtCommit(
                  openPath,
                  side === "LEFT" ? oid : (at?.walk.revs.right ?? oid),
                  start,
                )
              }
            >
              {side === "LEFT" ? "Open the file as you reviewed it" : "Open the file as it is now"}
            </Button>
          </div>
        </section>
      );
    }
    return (
      <section className={classes.group} aria-label={`Reviewed at ${short}`}>
        <div className={classes.groupHead}>
          <span>
            Reviewed at <code>{short}</code>
          </span>
          <Button variant="ghost" onClick={() => openChangedSince(group, openPath)}>
            Open
          </Button>
        </div>
        {movedRow}
        <div className={classes.note}>Open shows this change</div>
      </section>
    );
  }

  const shown = isPage ? readyDiff(diff.data, session) : diff.data;
  const file = fileOfGroup(shown, group);
  // The since view lists a renamed file under its new path: Mark reviewed and Open use that.
  const fileKey = file ? (file.path ?? file.oldPath ?? viewPath) : viewPath;
  const hunks = hunksOfGroup(file, group);

  let body: ReactNode;
  const retry = isPage && (
    <Button size="sm" onClick={() => void diff.refetch()}>
      Retry
    </Button>
  );
  if (diff.isError && !(isPage && shown !== undefined)) {
    body = <div className={classes.note}>Couldn't load this change {retry}</div>;
  } else if (shown === undefined) {
    body = <LoadingLine text="Loading…" size="sm" className={classes.note} />;
  } else if (hunks.length === 0) body = <div className={classes.note}>Open shows this change</div>;
  else if (isPage) {
    body = (
      <>
        {diff.isError && <PageNote>Couldn't refresh this {retry}</PageNote>}
        <PageExcerpts
          group={group}
          diff={shown}
          code={{ file: file ?? null, revs: shown.revs, session, scope: group.since }}
        />
      </>
    );
  } else {
    body = hunks.map((hunk) => (
      <SinceSnippet
        key={`${hunk.oldStart}:${hunk.newStart}`}
        since={group.since}
        path={fileKey}
        file={file ?? null}
        revs={shown.revs}
        session={session}
        hunk={hunk}
        rows={group.viewRows}
      />
    ));
  }

  return (
    <section className={classes.group} aria-label={`Reviewed at ${short}`}>
      <div className={classes.groupHead}>
        <span>
          Reviewed at <code>{short}</code>
        </span>
        <Button variant="ghost" onClick={() => openChangedSince(group, fileKey)}>
          Open
        </Button>
      </div>
      {movedRow}
      {body}
    </section>
  );
};

/** Comes over lines that are on the page, so the page keeps the reader's place. */
const PageNote = ({ children }: { children: ReactNode }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, NOTE_BLOCK);
  return (
    <div ref={ref} role="status" className={sinceRecipe().note}>
      {children}
    </div>
  );
};

const NOTE_BLOCK = { kind: "block" } as const;

type ExcerptCode = Omit<ComponentProps<typeof ExcerptTable>, "excerpt">;

/** The excerpts of a group on its page: all that a mark of it is of, from its first line to its last. */
const PageExcerpts = ({
  group,
  diff,
  code,
}: {
  group: SinceGroupPayload;
  diff: DiffResponse;
  code: ExcerptCode;
}): ReactNode => {
  const view = useWalkView()?.view ?? null;
  const whole = useUi((state) =>
    view === null ? undefined : walkStateIn(state, view.scope, view.walk.id)?.whole,
  );
  const excerpts = excerptsOf(diff, group, whole ?? []);
  const isDrawn = view !== null;
  // Each time it is drawn: `r` marks only what stands here by then.
  useLayoutEffect(() => (isDrawn ? noteExcerpts(group, excerpts) : undefined));
  if (view === null) return null;
  return excerpts.map((excerpt) => (
    <PageExcerpt key={excerpt.key} view={view} group={group} excerpt={excerpt} code={code} />
  ));
};

const PageExcerpt = ({
  view,
  group,
  excerpt: { key, lines, hidden, isCut },
  code,
}: {
  view: WalkView;
  group: SinceGroupPayload;
  excerpt: Excerpt;
  code: ExcerptCode;
}): ReactNode => {
  const classes = sinceRecipe();
  const at = useContext(WalkStopContext);
  const said = saidOfExcerpt(view, group, key);
  const { props, isAsSaid } = usePress(said, isSaid);
  return (
    <div className={classes.snippet}>
      <div className={classes.snippetCode}>
        <ExcerptTable excerpt={{ lines, anchorStart: -1, anchorEnd: -1 }} {...code} />
      </div>
      <div className={classes.actions}>
        {hidden > 0 && (
          <Button variant="ghost" onClick={() => showWhole(view, [key])}>
            Show {plural(hidden, "more line", "more lines")} of this change
          </Button>
        )}
        <Button
          variant="ghost"
          disabled={at?.isCurrent !== true || isCut}
          title={isCut ? whyOff({ does: "show", lines: hidden, keys: [key] }) : undefined}
          {...props}
          onClick={() => {
            if (isAsSaid()) markExcerpt(group, key, said);
          }}
        >
          Mark reviewed
        </Button>
      </div>
    </div>
  );
};

const SinceSnippet = ({
  since,
  path,
  file,
  revs,
  session,
  hunk,
  rows,
}: {
  since: string;
  path: string;
  file: DiffFile | null;
  revs: DiffResponse["revs"];
  session: SessionWithRanges | undefined;
  hunk: DiffHunk;
  rows: SinceRows;
}): ReactNode => {
  const classes = sinceRecipe();
  const first = hunk.lines.findIndex((line) => lineInRows(line, rows));
  const start = Math.max(0, first - SNIPPET_CONTEXT);
  const lines = hunk.lines.slice(start, start + SNIPPET_MAX_LINES);
  const hidden = hunk.lines.length - lines.length;
  const at = useContext(WalkStopContext);
  // Of what is shown: the lines left after a mark are shown next.
  const canMark = (): boolean => isChangeOfStop(at, path, lines, revs.right);
  const isMarkable = canMark();
  return (
    <div className={classes.snippet}>
      <div className={classes.snippetCode}>
        <ExcerptTable
          excerpt={{ lines, anchorStart: -1, anchorEnd: -1 }}
          file={file}
          revs={revs}
          session={session}
          scope={since}
        />
      </div>
      <div className={classes.actions}>
        {hidden > 0 && (
          <div className={classes.note}>
            {`${plural(hidden, "more line", "more lines")} in this change; Open shows ${hidden === 1 ? "it" : "them"}`}
          </div>
        )}
        <Button
          variant="ghost"
          disabled={!isMarkable}
          title={isMarkable ? undefined : NOT_OF_STOP}
          onClick={() => {
            if (canMark()) void markChangedSinceReviewed(since, path, lines, revs);
          }}
        >
          Mark reviewed
        </Button>
      </div>
    </div>
  );
};
