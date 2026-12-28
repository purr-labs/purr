import { useEffect, useRef, useState, type ReactNode } from "react";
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
  openTakenLines,
  switchScope,
} from "../actions.ts";
import { css, sva } from "styled-system/css";
import { carryOverLine } from "../lib/carryOver.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { listedPath } from "../lib/goneFiles.ts";
import { changedLines, itemsText } from "../lib/removals.ts";
import { parseScope, sinceScopeOf, type SessionWithRanges } from "../lib/scope.ts";
import { SNIPPET_CONTEXT, useMovedSinceReview, useScopeDiff, useSession } from "../queries.ts";
import {
  closeSinceNotice,
  openHelpTab,
  openSinceNotice,
  showAllSince,
  showSource,
  showsSource,
  useUi,
} from "../store.ts";
import { HStack } from "@/ui";
import { Button } from "../ui/Button/Button.tsx";
import { Popover } from "../ui/Popover/Popover.tsx";
import { ExcerptTable } from "./ExcerptTable.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import { formatLocation } from "./MoveMarkers.tsx";
import { LoadingLine } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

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

const inRows = (rows: SinceRows, side: "LEFT" | "RIGHT", line: number): boolean =>
  rows.some((row) => row.side === side && row.start <= line && line <= row.end);

/** Whether a changed line is one the group lists: a deleted line on the old side, an added line on the new. */
const lineInRows = (line: DiffLine, rows: SinceRows): boolean => {
  if (line.type === "del" && line.oldNumber !== null) return inRows(rows, "LEFT", line.oldNumber);
  if (line.type === "add" && line.newNumber !== null) return inRows(rows, "RIGHT", line.newNumber);
  return false;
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
  const [compareWitness, setCompareWitness] = useState<MovedSinceReview | null>(null);
  const entries = session?.summary.changedSinceReview ?? [];
  const unplaced = session?.summary.unplacedReviews ?? 0;
  const carryOver = session?.summary.carryOver ?? null;
  const visible = scope === "head" && (entries.length > 0 || unplaced > 0 || carryOver !== null);
  const open = visible && pr !== null && notice?.prKey === pr.locator;
  const only = notice?.only ?? null;
  const matching =
    only === null ? entries : entries.filter((entry) => only.includes(listedPath(entry)));
  // A filter none of whose files has an entry any more shows everything,
  // for the rest of this open (spec §3.1).
  const filtered = only !== null && matching.length > 0;
  const shown = filtered ? matching : entries;
  const offerAll = filtered && shown.length < entries.length;
  const movedSinceQuery = useMovedSinceReview(pr, { enabled: visible });
  const isPending = movedSinceQuery.data?.pending ?? false;
  const isIncomplete = movedSinceQuery.data?.incomplete ?? false;
  const witnesses = movedSinceQuery.data?.moves ?? [];

  // The panel belongs to one PR's All changes: another PR, another scope, or
  // the last entry clearing closes it.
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

  if (!visible || !session) return null;

  const lines = entries.reduce((sum, entry) => sum + changedLines(entry), 0);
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
    tip =
      parts.length === 0
        ? "Some lines you reviewed could not be compared"
        : `${list} changed since your review`;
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
                <div role="list" className={classes.list}>
                  {shown.map((entry) => (
                    <SinceEntry
                      key={entry.fileId}
                      entry={entry}
                      commits={session.commits}
                      witnesses={witnesses}
                      onCompareWitness={(w) => setCompareWitness(w)}
                    />
                  ))}
                </div>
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
      {compareWitness && (
        <MoveComparison
          witness={compareWitness}
          source={{ kind: "sinceReview", witness: compareWitness }}
          onClose={() => setCompareWitness(null)}
        />
      )}
    </Popover.Root>
  );
};

const SinceEntry = ({
  entry,
  commits,
  witnesses,
  onCompareWitness,
}: {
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
        : changedLines(entry) === 0
          ? "could not be compared"
          : plural(changedLines(entry), "line no longer stands", "lines no longer stand");
  const before = entry.linesBeforeForcePush ?? 0;
  const headPath = entry.headPath ?? entry.path;
  // The file's own diff shows all of it where it happened, so the panel only leads there.
  const isSource = useUi((state) => showsSource(state, listedPath(entry)));
  const isShownInline = entry.items.length > 0 && isSource;
  const classes = sinceRecipe();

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
            <Button variant="ghost" onClick={() => void markRenameReviewed(headPath)}>
              Mark reviewed
            </Button>
            <Button variant="ghost" onClick={() => openChangedSinceHead(headPath)}>
              Open
            </Button>
          </div>
        </div>
      )}
      {isShownInline && (
        <div className={classes.movedRow}>
          <span>
            {itemsText(entry.items)}
            {before >= entry.lines && ", reviewed before a force-push"}
          </span>
          <Button variant="ghost" onClick={() => openTakenLines(entry)}>
            Show in diff
          </Button>
        </div>
      )}
      {!isShownInline && before > 0 && (
        <div className={classes.movedRow}>
          <span>{plural(before, "line", "lines")} reviewed before a force-push</span>
          <Button
            variant="ghost"
            onClick={() => {
              showSource(listedPath(entry));
              openTakenLines(entry);
            }}
          >
            Show source
          </Button>
        </div>
      )}
      {entry.groups.map((group) => (
        <SinceGroup
          key={`${group.since}:${group.viewPath ?? ""}`}
          group={group}
          isShownInline={isShownInline}
          commits={commits}
          witnesses={witnesses}
          onCompareWitness={onCompareWitness}
        />
      ))}
    </div>
  );
};

const SinceGroup = ({
  group,
  isShownInline,
  commits,
  witnesses,
  onCompareWitness,
}: {
  group: SinceGroupPayload;
  /** The file's own diff shows the group's lines: no snippet, and no mark from here. */
  isShownInline: boolean;
  commits: Commits;
  witnesses: readonly MovedSinceReview[];
  onCompareWitness: (witness: MovedSinceReview) => void;
}): ReactNode => {
  const classes = sinceRecipe();
  const session = useSession().data;
  const viewPath = group.viewPath;
  const diff = useScopeDiff(group.since, viewPath ?? group.path, !isShownInline);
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

  if (isShownInline) {
    return movedRow === null ? null : (
      <section className={classes.group} aria-label={`Reviewed at ${short}`}>
        {movedRow}
      </section>
    );
  }

  if (viewPath === null) {
    return (
      <section className={classes.group} aria-label={`Reviewed at ${short}`}>
        <div className={classes.groupHead}>
          <span>
            Reviewed at <code>{short}</code>
          </span>
          <Button variant="ghost" onClick={() => openChangedSince(group, group.path)}>
            Open
          </Button>
        </div>
        {movedRow}
        <div className={classes.note}>Open shows this change</div>
      </section>
    );
  }

  const isListed = (line: DiffLine): boolean => lineInRows(line, group.viewRows);
  const file = diff.data?.files.find(
    (candidate) => candidate.path === viewPath || candidate.oldPath === viewPath,
  );
  // The since view lists a renamed file under its new path: Mark reviewed and Open use that.
  const fileKey = file ? (file.path ?? file.oldPath ?? viewPath) : viewPath;
  const hunks = file?.hunks.filter((hunk) => hunk.lines.some(isListed)) ?? [];

  let body: ReactNode;
  if (diff.isPending) body = <LoadingLine text="Loading…" size="sm" className={classes.note} />;
  else if (diff.isError) body = <div className={classes.note}>Couldn't load this change</div>;
  else if (hunks.length === 0) body = <div className={classes.note}>Open shows this change</div>;
  else {
    body = hunks.map((hunk) => (
      <SinceSnippet
        key={`${hunk.oldStart}:${hunk.newStart}`}
        since={group.since}
        path={fileKey}
        file={file ?? null}
        revs={diff.data?.revs ?? null}
        session={session}
        hunk={hunk}
        isListed={isListed}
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

const SinceSnippet = ({
  since,
  path,
  file,
  revs,
  session,
  hunk,
  isListed,
}: {
  since: string;
  path: string;
  file: DiffFile | null;
  revs: DiffResponse["revs"] | null;
  session: SessionWithRanges | undefined;
  hunk: DiffHunk;
  isListed: (line: DiffLine) => boolean;
}): ReactNode => {
  const classes = sinceRecipe();
  const first = hunk.lines.findIndex(isListed);
  const start = Math.max(0, first - SNIPPET_CONTEXT);
  const lines = hunk.lines.slice(start, start + SNIPPET_MAX_LINES);
  const hidden = hunk.lines.length - lines.length;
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
        <Button variant="ghost" onClick={() => void markChangedSinceReviewed(since, path, hunk)}>
          Mark reviewed
        </Button>
      </div>
    </div>
  );
};
