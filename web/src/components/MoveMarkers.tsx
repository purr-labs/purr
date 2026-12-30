import {
  createContext,
  useContext,
  useEffect,
  useId,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import type {
  CodeMove,
  CodeMoveSymbolChange,
  DiffLine,
  MovedSinceReview,
  MovesResponse,
} from "@purr/api-types";
import { ArrowRightLeft, Check, ChevronDown, Redo2, TriangleAlert } from "lucide-react";
import { css, cva, sva } from "styled-system/css";
import { jumpToMoveLocation, openSinceSource } from "../actions.ts";
import { isSnapshotChangedError } from "../api.ts";
import { SNAPSHOT_CHANGED_NOTICE, SnapshotRefreshButton } from "./SnapshotChangedNotice.tsx";
import { getMoveGroup, type FileMoves } from "../lib/movedCode.ts";
import { PlaceRow } from "../lib/placeKeeper.ts";
import type { MoveCoverageInfo } from "../lib/moveReview.ts";
import { scopeRevs } from "../lib/scope.ts";
import { useConsumerSession, useMoves } from "../queries.ts";
import { FolderMovesContext } from "./DiffPane.tsx";
import { MoveLaneAcross } from "./MoveLaneCell.tsx";
import { useUi } from "../store.ts";
import { Button, IconButton } from "../ui/Button/Button.tsx";
import { Spinner } from "./Spinner.tsx";
import { Menu } from "../ui/Menu/Menu.tsx";
import { Popover } from "../ui/Popover/Popover.tsx";
import { Tooltip } from "../ui/Tooltip/Tooltip.tsx";

const markerRowRecipe = cva({
  variants: {
    split: {
      false: { background: "bg.sunken" },
      true: { background: "transparent" },
    },
  },
  defaultVariants: {
    split: false,
  },
});

const markerFrameRecipe = sva({
  slots: ["cell", "content", "icon", "text", "actions"],
  base: {
    cell: {
      paddingBlock: "2",
      paddingInline: "4",
      background: "bg.sunken",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "border.muted",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "border.muted",
    },
    content: {
      display: "flex",
      alignItems: "center",
      columnGap: "4",
      rowGap: "4",
      fontSize: "small",
      color: "text",
      fontFamily: "sans",
      lineHeight: "[20px]",
    },
    icon: {
      color: "text.muted",
      fontSize: "body",
      userSelect: "none",
    },
    text: {
      fontWeight: "medium",
      "& code": {
        fontFamily: "mono",
        fontSize: "small",
      },
    },
    actions: {
      display: "flex",
      gap: "3",
      flex: "[1 0 auto]",
      justifyContent: "flex-end",
    },
  },
  variants: {
    split: {
      false: {},
      true: {
        content: {
          flexWrap: "wrap",
          rowGap: "2",
        },
        text: {
          minWidth: "[0]",
          overflowWrap: "anywhere",
        },
      },
    },
    splitSecond: {
      false: {},
      true: {
        cell: {
          borderLeftWidth: "1px",
          borderLeftStyle: "solid",
          borderLeftColor: "border.muted",
        },
      },
    },
  },
  defaultVariants: {
    split: false,
    splitSecond: false,
  },
});

const moveEmptyCellRecipe = cva({
  base: {
    display: "table-cell",
  },
  variants: {
    bare: {
      true: {
        background: "bg.sunken",
      },
      false: {},
    },
  },
  defaultVariants: {
    bare: false,
  },
});

const moveBadgeRecipe = cva({
  base: {
    display: "inline-flex",
    flex: "none",
    whiteSpace: "nowrap",
    alignItems: "center",
    // oxlint-disable-next-line @pandacss/prefer-token -- 1px vertical padding preserves diff.css .move-badge geometry
    paddingBlock: "[1px]",
    paddingInline: "3",
    borderRadius: "full",
    // oxlint-disable-next-line @pandacss/prefer-token -- 10px font size preserves diff.css .move-badge geometry
    fontSize: "[10px]",
    textTransform: "uppercase",
    fontWeight: "semibold",
    letterSpacing: "[0.04em]",
    lineHeight: "[14px]",
    borderWidth: "1px",
    borderStyle: "solid",
  },
  variants: {
    kind: {
      exact: {
        background: "[color-mix(in srgb, {colors.green} 15%, transparent)]",
        color: "green",
        borderColor: "[color-mix(in srgb, {colors.green} 30%, transparent)]",
      },
      edited: {
        background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
        color: "yellow",
        borderColor: "[color-mix(in srgb, {colors.yellow} 30%, transparent)]",
      },
    },
  },
});

const moveReviewChipRecipe = sva({
  slots: ["root", "icon", "text"],
  base: {
    root: {
      display: "inline-flex",
      alignItems: "center",
      gap: "1",
      // oxlint-disable-next-line @pandacss/prefer-token -- 1px vertical padding preserves diff.css .move-review-chip geometry
      paddingBlock: "[1px]",
      paddingInline: "2",
      borderRadius: "sm",
      fontSize: "small",
      fontWeight: "medium",
      lineHeight: "[16px]",
      userSelect: "none",
      borderWidth: "1px",
      borderStyle: "solid",
    },
    icon: {
      display: "inline-flex",
      alignItems: "center",
    },
    text: {},
  },
  variants: {
    tone: {
      reviewed: {
        root: {
          background: "[color-mix(in srgb, {colors.green} 15%, transparent)]",
          color: "green",
          borderColor: "[color-mix(in srgb, {colors.green} 30%, transparent)]",
        },
      },
      "other-reviewed": {
        root: {
          background: "[color-mix(in srgb, {colors.accent} 15%, transparent)]",
          color: "accent",
          borderColor: "[color-mix(in srgb, {colors.accent} 30%, transparent)]",
        },
      },
      "this-reviewed": {
        root: {
          background: "[color-mix(in srgb, {colors.accent} 15%, transparent)]",
          color: "accent",
          borderColor: "[color-mix(in srgb, {colors.accent} 30%, transparent)]",
        },
      },
      partial: {
        root: {
          background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
          color: "yellow",
          borderColor: "[color-mix(in srgb, {colors.yellow} 30%, transparent)]",
        },
      },
    },
  },
});

const moveStatusBannerRecipe = cva({
  base: {
    paddingBlock: "3",
    paddingInline: "5",
    fontSize: "caption",
    borderRadius: "sm",
    display: "flex",
    alignItems: "center",
    gap: "4",
  },
  variants: {
    status: {
      loading: {
        background: "bg.sunken",
        color: "text.muted",
      },
      error: {
        background: "[color-mix(in srgb, {colors.red} 15%, transparent)]",
        color: "red",
      },
      limited: {
        background: "[color-mix(in srgb, {colors.yellow} 15%, transparent)]",
        color: "yellow",
        overflowWrap: "anywhere",
        wordBreak: "break-word",
        lineHeight: "[1.4]",
      },
    },
  },
});

const markerSymbolClass = css({
  fontFamily: "mono",
  fontSize: "small",
});

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

const markerActionsClass = markerFrameRecipe().actions;

export interface MoveContextValue {
  fileMoves: FileMoves;
  onCompare: (move: CodeMove, opener: HTMLElement | null) => void;
  base: string;
  head: string;
  coverageFor?: (move: CodeMove) => MoveCoverageInfo;
  allMoves?: readonly CodeMove[];
  sinceReview?: ReadonlyMap<number, MovedSinceReview[]>;
  onCompareSinceReview?: (witness: MovedSinceReview, opener: HTMLElement | null) => void;
  onOpenSinceSource?: (witness: MovedSinceReview) => void;
}

export const MoveContext = createContext<MoveContextValue | null>(null);
export const useMoveContext = (): MoveContextValue | null => useContext(MoveContext);

export const formatLocation = (
  loc: { path: string; startLine: number; endLine: number },
  inPath?: string,
): string => {
  if (inPath !== undefined && loc.path === inPath) {
    return loc.startLine === loc.endLine
      ? `line ${loc.startLine}`
      : `lines ${loc.startLine}–${loc.endLine}`;
  }
  return `${loc.path}:${loc.startLine}–${loc.endLine}`;
};

export const formatDestinations = (
  targets: Array<{ path: string; startLine: number; endLine: number }>,
  maxVisible = 2,
  inPath?: string,
): string => {
  if (targets.length === 0) return "";
  if (targets.length === 1) return formatLocation(targets[0]!, inPath);
  if (targets.length === 2) {
    return `${formatLocation(targets[0]!, inPath)}, ${formatLocation(targets[1]!, inPath)}`;
  }
  if (targets.length <= maxVisible) {
    return targets.map((t) => formatLocation(t, inPath)).join(", ");
  }
  const shown = targets
    .slice(0, maxVisible)
    .map((t) => formatLocation(t, inPath))
    .join(", ");
  const remaining = targets.length - maxVisible;
  return `${shown}, and ${remaining} more`;
};

export const formatSources = (
  sources: Array<{ path: string; startLine: number; endLine: number }>,
  maxVisible?: number,
  inPath?: string,
): string => {
  if (sources.length === 0) return "";
  if (sources.length === 1) return formatLocation(sources[0]!, inPath);
  if (maxVisible !== undefined && sources.length > maxVisible) {
    const shown = sources
      .slice(0, maxVisible)
      .map((s) => formatLocation(s, inPath))
      .join(", ");
    const remaining = sources.length - maxVisible;
    return `${shown}, and ${remaining} more`;
  }
  return sources.map((s) => formatLocation(s, inPath)).join(", ");
};

export const formatTogetherWith = (
  siblingSources: Array<{ path: string; startLine?: number; endLine?: number }>,
  maxVisible = 1,
  inPath?: string,
): string => {
  if (siblingSources.length === 0) return "";
  const formatSibling = (s: { path: string; startLine?: number; endLine?: number }): string => {
    if (
      inPath !== undefined &&
      s.path === inPath &&
      s.startLine !== undefined &&
      s.endLine !== undefined
    ) {
      return formatLocation({ path: s.path, startLine: s.startLine, endLine: s.endLine }, inPath);
    }
    return s.path;
  };
  if (siblingSources.length === 1) {
    return `together with ${formatSibling(siblingSources[0]!)}`;
  }
  const shown = siblingSources.slice(0, maxVisible).map(formatSibling).join(", ");
  const remaining = siblingSources.length - maxVisible;
  return `together with ${shown}, and ${remaining} other${remaining === 1 ? "" : "s"}`;
};

export interface GroupedSourceMove {
  primary: CodeMove;
  groupMoves: CodeMove[];
}

export const groupSourceMoves = (moves: readonly CodeMove[]): GroupedSourceMove[] => {
  const groups = new Map<string, CodeMove[]>();
  const standalone: CodeMove[] = [];

  for (const m of moves) {
    const group = getMoveGroup(m);
    if (group && group.groupRole === "source") {
      const list = groups.get(group.groupId) ?? [];
      list.push(m);
      groups.set(group.groupId, list);
    } else {
      standalone.push(m);
    }
  }

  const result: GroupedSourceMove[] = [];
  for (const groupMoves of groups.values()) {
    result.push({ primary: groupMoves[0]!, groupMoves });
  }
  for (const m of standalone) {
    result.push({ primary: m, groupMoves: [m] });
  }
  return result;
};

export interface GroupedTargetMove {
  primary: CodeMove;
  groupMoves: CodeMove[];
}

export const groupTargetMoves = (moves: readonly CodeMove[]): GroupedTargetMove[] => {
  const groups = new Map<string, CodeMove[]>();
  const standalone: CodeMove[] = [];

  for (const m of moves) {
    const group = getMoveGroup(m);
    if (group && group.groupRole === "target") {
      const list = groups.get(group.groupId) ?? [];
      list.push(m);
      groups.set(group.groupId, list);
    } else {
      standalone.push(m);
    }
  }

  const result: GroupedTargetMove[] = [];
  for (const groupMoves of groups.values()) {
    result.push({ primary: groupMoves[0]!, groupMoves });
  }
  for (const m of standalone) {
    result.push({ primary: m, groupMoves: [m] });
  }
  return result;
};

export interface MoveMarkerRowProps {
  move: CodeMove;
  role: "source" | "target";
  columns: number;
  onCompare: (move: CodeMove, opener: HTMLElement | null) => void;
  groupMoves?: CodeMove[];
}

const stopGesture: MouseEventHandler = (e) => {
  e.stopPropagation();
};

/**
 * A full-width block marker row rendered above the first line of a moved or copied
 * code block in the unified diff table. Includes compare and navigation actions.
 * Stops propagation on all mouse events to keep from interfering with
 * gutter drag selection.
 */
export const MoveMarkerRow = ({
  move,
  role,
  columns,
  onCompare,
  groupMoves,
}: MoveMarkerRowProps): ReactNode => (
  <PlaceRow
    className={markerRowRecipe({ split: false })}
    data-move-marker-row=""
    data-move-id={move.id}
    data-move-role={role}
    onClick={stopGesture}
    onMouseDown={stopGesture}
    onMouseEnter={stopGesture}
  >
    <MoveMarkerCell
      move={move}
      role={role}
      colSpan={columns}
      onCompare={onCompare}
      groupMoves={groupMoves}
    />
  </PlaceRow>
);

interface MoveMarkerCellProps {
  move: CodeMove;
  role: "source" | "target";
  colSpan: number;
  onCompare: (move: CodeMove, opener: HTMLElement | null) => void;
  groupMoves?: CodeMove[];
  split?: boolean;
  splitSecond?: boolean;
}

const SYMBOL_CHANGE_LABELS: Record<CodeMoveSymbolChange, string> = {
  renamed: "renamed",
  signature: "signature changed",
  body: "body changed",
  reindented: "reindented",
};

export const formatSymbolMoveBadge = (changes: readonly CodeMoveSymbolChange[]): string => {
  if (changes.length === 0) return "Moved";
  const joined = changes.map((c) => SYMBOL_CHANGE_LABELS[c]).join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
};

interface MarkerCellFrameProps {
  colSpan: number;
  split?: boolean;
  splitSecond?: boolean;
  dataAttributes?: Record<string, string | undefined>;
  infoText: ReactNode;
  chips?: ReactNode;
  actions: ReactNode;
}

// Built once: a move marker renders in every moved block's diff rows.
const MOVE_MARKER_ICON = <Redo2 size={14} className={inlineIconClass} aria-hidden="true" />;
const MENU_CARET = <ChevronDown size={12} aria-hidden="true" />;

const MarkerCellFrame = ({
  colSpan,
  split = false,
  splitSecond = false,
  dataAttributes,
  infoText,
  chips,
  actions,
}: MarkerCellFrameProps): ReactNode => {
  const frameClasses = markerFrameRecipe({ split, splitSecond });
  return (
    <td colSpan={colSpan} className={frameClasses.cell} {...dataAttributes}>
      <div className={frameClasses.content}>
        <span className={frameClasses.icon} aria-hidden="true">
          {MOVE_MARKER_ICON}
        </span>
        <span data-move-marker-text="" className={frameClasses.text}>
          {infoText}
        </span>
        {chips}
        {actions}
      </div>
    </td>
  );
};

const MoveMarkerCell = ({
  move,
  role,
  colSpan,
  onCompare,
  groupMoves,
  split = false,
  splitSecond = false,
}: MoveMarkerCellProps): ReactNode => {
  const isSource = role === "source";
  const inPath = isSource ? move.source.path : move.target.path;
  const group = getMoveGroup(move);
  const isCopyGroup = group !== null;
  const isFanIn = group !== null && group.groupRole === "target";
  const otherEndpoint = isSource ? move.target : move.source;
  const otherSide = isSource ? "RIGHT" : "LEFT";
  const navLabel = isSource ? "Go to destination" : "Go to source";

  const moveContext = useMoveContext();
  const allGroupMoves =
    (groupMoves && groupMoves.length > 1 ? groupMoves : null) ??
    (group && moveContext?.allMoves
      ? moveContext.allMoves.filter((m) => getMoveGroup(m)?.groupId === group.groupId)
      : (groupMoves ?? [move]));

  let infoText: ReactNode;
  let badgeText: string;
  let badgeKind: "exact" | "edited" = move.kind;

  if (move.symbol && !isCopyGroup) {
    const loc = formatLocation(otherEndpoint, inPath);
    const isRenamed = move.symbol.changes.includes("renamed");
    if (isRenamed) {
      infoText = isSource ? (
        <>
          Moved to {loc}, now{" "}
          <code data-move-marker-symbol="" className={markerSymbolClass}>
            {move.symbol.newName}
          </code>
        </>
      ) : (
        <>
          Moved from {loc}, was{" "}
          <code data-move-marker-symbol="" className={markerSymbolClass}>
            {move.symbol.oldName}
          </code>
        </>
      );
    } else {
      infoText = isSource ? `Moved to ${loc}` : `Moved from ${loc}`;
    }
    badgeKind = "edited";
    badgeText = formatSymbolMoveBadge(move.symbol.changes);
  } else if (!isCopyGroup) {
    infoText = isSource
      ? `Moved to ${formatLocation(otherEndpoint, inPath)}`
      : `Moved from ${formatLocation(otherEndpoint, inPath)}`;
    badgeText = move.kind === "exact" ? "Moved unchanged" : "Moved with changes";
  } else if (!isFanIn) {
    // Fan-out copy group (groupRole === "source")
    if (isSource) {
      const targets = allGroupMoves.map((m) => m.target);
      infoText = `Copied to ${formatDestinations(targets, 2, inPath)}`;
      badgeText = move.kind === "exact" ? "Copied unchanged" : "Copied with changes";
    } else {
      // Destination block: notes that the block also exists elsewhere
      const otherTargets = allGroupMoves.filter((m) => m.id !== move.id).map((m) => m.target);
      const alsoNote =
        otherTargets.length === 1
          ? otherTargets[0]!.path === inPath
            ? `also at ${formatLocation(otherTargets[0]!, inPath)}`
            : `also in ${otherTargets[0]!.path}`
          : otherTargets.length > 1
            ? `also in ${otherTargets.length} other places`
            : "";
      const fromStr = formatLocation(move.source, inPath);
      infoText = `Copied from ${fromStr}${alsoNote ? ` (${alsoNote})` : ""}`;
      badgeText = move.kind === "exact" ? "Copied unchanged" : "Copied with changes";
    }
  } else {
    // Fan-in consolidation group (groupRole === "target")
    if (role === "target") {
      // Pivot at target: verdict naming all sources
      const sources = allGroupMoves.map((m) => m.source);
      infoText = `Consolidated from ${formatSources(sources, undefined, inPath)}`;
      const allExact = allGroupMoves.every((m) => m.kind === "exact");
      badgeKind = allExact ? "exact" : "edited";
      badgeText = allExact ? "Consolidated unchanged" : "Consolidated with changes";
    } else {
      // Leaf at source: naming target and sibling source(s)
      const otherSources = allGroupMoves.filter((m) => m.id !== move.id).map((m) => m.source);
      const togetherWith = formatTogetherWith(otherSources, 1, inPath);
      infoText = `Consolidated into ${formatLocation(move.target, inPath)}${togetherWith ? `, ${togetherWith}` : ""}`;
      badgeText = move.kind === "exact" ? "Consolidated unchanged" : "Consolidated with changes";
    }
  }

  const coverage = moveContext?.coverageFor?.(move);

  let chip: ReactNode = null;
  if (coverage) {
    if (!isCopyGroup) {
      const thisCoverage = isSource ? coverage.source : coverage.target;
      const otherCoverage = isSource ? coverage.target : coverage.source;
      const otherNoun = isSource ? "the destination" : "the source";

      const isThisComplete =
        thisCoverage.totalLines > 0 && thisCoverage.coveredCount >= thisCoverage.totalLines;
      const isOtherComplete =
        otherCoverage.totalLines > 0 && otherCoverage.coveredCount >= otherCoverage.totalLines;
      const hasSomeCoverage = thisCoverage.coveredCount > 0 || otherCoverage.coveredCount > 0;

      if (hasSomeCoverage) {
        let chipText = "";
        let chipModifier: "reviewed" | "other-reviewed" | "this-reviewed" | "partial" = "partial";
        let icon: ReactNode = null;

        if (isThisComplete && isOtherComplete) {
          chipText = "Reviewed";
          chipModifier = "reviewed";
          icon = <Check size={11} strokeWidth={2.6} aria-hidden="true" />;
        } else if (isOtherComplete && !isThisComplete) {
          chipText = "Other side reviewed";
          chipModifier = "other-reviewed";
          icon = <ArrowRightLeft size={11} strokeWidth={2.4} aria-hidden="true" />;
        } else if (isThisComplete && !isOtherComplete) {
          chipText = "This side reviewed";
          chipModifier = "this-reviewed";
          icon = <Check size={11} strokeWidth={2.6} aria-hidden="true" />;
        } else {
          chipText = "Partly reviewed";
          chipModifier = "partial";
          icon = <Check size={11} strokeWidth={2.6} aria-hidden="true" />;
        }

        const accessibleLabel = `${thisCoverage.coveredCount} of ${thisCoverage.totalLines} moved lines reviewed here, ${otherCoverage.coveredCount} of ${otherCoverage.totalLines} at ${otherNoun}`;
        const chipClasses = moveReviewChipRecipe({ tone: chipModifier });

        chip = (
          <span
            data-move-review-chip={chipModifier}
            className={chipClasses.root}
            title={accessibleLabel}
            aria-label={accessibleLabel}
            role="status"
            onClick={stopGesture}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            <span className={chipClasses.icon} aria-hidden="true">
              {icon}
            </span>
            <span data-move-review-chip-text="" className={chipClasses.text}>
              {chipText}
            </span>
          </span>
        );
      }
    } else {
      // Group-level review status
      if (coverage.totalCovered > 0) {
        let chipText = "";
        let chipModifier: "reviewed" | "partial" = "partial";
        let icon: ReactNode = null;

        if (coverage.state === "checked") {
          chipText = "Reviewed";
          chipModifier = "reviewed";
          icon = <Check size={11} strokeWidth={2.6} aria-hidden="true" />;
        } else {
          chipText = "Partly reviewed";
          chipModifier = "partial";
          icon = <Check size={11} strokeWidth={2.6} aria-hidden="true" />;
        }

        const verb = isFanIn ? "consolidated" : "copied";
        const accessibleLabel = `${coverage.totalCovered} of ${coverage.totalLines} ${verb} lines reviewed across all endpoints`;
        const chipClasses = moveReviewChipRecipe({ tone: chipModifier });

        chip = (
          <span
            data-move-review-chip={chipModifier}
            className={chipClasses.root}
            title={accessibleLabel}
            aria-label={accessibleLabel}
            role="status"
            onClick={stopGesture}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            <span className={chipClasses.icon} aria-hidden="true">
              {icon}
            </span>
            <span data-move-review-chip-text="" className={chipClasses.text}>
              {chipText}
            </span>
          </span>
        );
      }
    }
  }

  let actionsNode: ReactNode = null;

  if (!isCopyGroup) {
    actionsNode = (
      <div className={markerActionsClass}>
        <Button
          size="sm"
          onClick={(e) => {
            stopGesture(e);
            onCompare(move, e.currentTarget);
          }}
          onMouseDown={stopGesture}
          onMouseEnter={stopGesture}
        >
          Compare
        </Button>
        <Button
          size="sm"
          onClick={(e) => {
            stopGesture(e);
            jumpToMoveLocation(otherEndpoint, otherSide);
          }}
          onMouseDown={stopGesture}
          onMouseEnter={stopGesture}
        >
          {navLabel}
        </Button>
      </div>
    );
  } else if (!isFanIn) {
    // Fan-out copy group (groupRole === "source")
    if (isSource) {
      // Choice of destination for Compare and Go-to
      actionsNode = (
        <div className={markerActionsClass}>
          <Menu.Root>
            <Menu.Trigger
              render={<Button size="sm" />}
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Compare {MENU_CARET}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start">
                <Menu.Popup role="menu" aria-label="Compare destination">
                  {allGroupMoves.map((m) => (
                    <Menu.Item
                      key={m.id}
                      label={formatLocation(m.target)}
                      onClick={(e) => {
                        stopGesture(e);
                        onCompare(m, e.currentTarget);
                      }}
                    />
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <Menu.Root>
            <Menu.Trigger
              render={<Button size="sm" />}
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Go to destination {MENU_CARET}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start">
                <Menu.Popup role="menu" aria-label="Go to destination">
                  {allGroupMoves.map((m) => (
                    <Menu.Item
                      key={m.id}
                      label={formatLocation(m.target)}
                      onClick={(e) => {
                        stopGesture(e);
                        jumpToMoveLocation(m.target, "RIGHT");
                      }}
                    />
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      );
    } else {
      // Destination navigation stays pairwise back to the source
      actionsNode = (
        <div className={markerActionsClass}>
          <Button
            size="sm"
            onClick={(e) => {
              stopGesture(e);
              onCompare(move, e.currentTarget);
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Compare
          </Button>
          <Button
            size="sm"
            onClick={(e) => {
              stopGesture(e);
              jumpToMoveLocation(move.source, "LEFT");
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Go to source
          </Button>
        </div>
      );
    }
  } else {
    // Fan-in consolidation group (groupRole === "target")
    if (role === "target") {
      // Choice of source for Compare and Go-to
      actionsNode = (
        <div className={markerActionsClass}>
          <Menu.Root>
            <Menu.Trigger
              render={<Button size="sm" />}
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Compare {MENU_CARET}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start">
                <Menu.Popup role="menu" aria-label="Compare source">
                  {allGroupMoves.map((m) => (
                    <Menu.Item
                      key={m.id}
                      label={formatLocation(m.source)}
                      onClick={(e) => {
                        stopGesture(e);
                        onCompare(m, e.currentTarget);
                      }}
                    />
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <Menu.Root>
            <Menu.Trigger
              render={<Button size="sm" />}
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Go to source {MENU_CARET}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="start">
                <Menu.Popup role="menu" aria-label="Go to source">
                  {allGroupMoves.map((m) => (
                    <Menu.Item
                      key={m.id}
                      label={formatLocation(m.source)}
                      onClick={(e) => {
                        stopGesture(e);
                        jumpToMoveLocation(m.source, "LEFT");
                      }}
                    />
                  ))}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      );
    } else {
      // Source navigation in fan-in goes to destination
      actionsNode = (
        <div className={markerActionsClass}>
          <Button
            size="sm"
            onClick={(e) => {
              stopGesture(e);
              onCompare(move, e.currentTarget);
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Compare
          </Button>
          <Button
            size="sm"
            onClick={(e) => {
              stopGesture(e);
              jumpToMoveLocation(move.target, "RIGHT");
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Go to destination
          </Button>
        </div>
      );
    }
  }

  return (
    <MarkerCellFrame
      colSpan={colSpan}
      split={split}
      splitSecond={splitSecond}
      dataAttributes={{
        "data-move-id": move.id,
        "data-move-role": role,
      }}
      infoText={infoText}
      chips={
        <>
          <span data-move-badge={badgeKind} className={moveBadgeRecipe({ kind: badgeKind })}>
            {badgeText}
          </span>
          {chip}
        </>
      }
      actions={actionsNode}
    />
  );
};

export interface SinceReviewMarkerCellProps {
  witness: MovedSinceReview;
  colSpan: number;
  onCompare?: (witness: MovedSinceReview, opener: HTMLElement | null) => void;
  onOpenSource?: (witness: MovedSinceReview) => void;
  split?: boolean;
  splitSecond?: boolean;
}

export const SinceReviewMarkerCell = ({
  witness,
  colSpan,
  onCompare,
  onOpenSource,
  split = false,
  splitSecond = false,
}: SinceReviewMarkerCellProps): ReactNode => {
  const session = useConsumerSession();
  const shortR =
    session?.commits.find((c) => c.oid === witness.reviewedAt)?.short ??
    witness.reviewedAt.slice(0, 7);

  const totalLines = witness.source.endLine - witness.source.startLine + 1;
  const reviewedCount = witness.reviewed.reduce((sum, [start, end]) => sum + (end - start + 1), 0);
  const isFullyReviewed = reviewedCount >= totalLines;
  const infoText = `Moved from ${formatLocation(witness.source, witness.target.path)}`;

  const kindChip = (
    <span data-move-badge="exact" className={moveBadgeRecipe({ kind: "exact" })}>
      Moved unchanged
    </span>
  );
  const reviewChip = isFullyReviewed ? (
    <span data-move-badge="exact" className={moveBadgeRecipe({ kind: "exact" })}>
      Reviewed at {shortR}
    </span>
  ) : (
    <span data-move-badge="edited" className={moveBadgeRecipe({ kind: "edited" })}>
      Partly reviewed · {reviewedCount} of {totalLines}
    </span>
  );

  const actionsNode = (
    <div className={markerActionsClass}>
      <Button
        size="sm"
        onClick={(e) => {
          stopGesture(e);
          onCompare?.(witness, e.currentTarget);
        }}
        onMouseDown={stopGesture}
        onMouseEnter={stopGesture}
      >
        Compare
      </Button>
      <Button
        size="sm"
        onClick={(e) => {
          stopGesture(e);
          if (onOpenSource) {
            onOpenSource(witness);
          } else {
            void openSinceSource(witness);
          }
        }}
        onMouseDown={stopGesture}
        onMouseEnter={stopGesture}
      >
        Go to source
      </Button>
    </div>
  );

  return (
    <MarkerCellFrame
      colSpan={colSpan}
      split={split}
      splitSecond={splitSecond}
      dataAttributes={{
        "data-witness-id": witness.id,
        "data-move-role": "target",
      }}
      infoText={infoText}
      chips={
        <>
          {kindChip}
          {reviewChip}
        </>
      }
      actions={actionsNode}
    />
  );
};

export interface SinceReviewMarkerRowProps {
  witness: MovedSinceReview;
  columns: number;
  onCompare?: (witness: MovedSinceReview, opener: HTMLElement | null) => void;
  onOpenSource?: (witness: MovedSinceReview) => void;
}

export const SinceReviewMarkerRow = ({
  witness,
  columns,
  onCompare,
  onOpenSource,
}: SinceReviewMarkerRowProps): ReactNode => (
  <PlaceRow
    className={markerRowRecipe({ split: false })}
    data-move-marker-row=""
    data-witness-id={witness.id}
    data-move-role="target"
    onClick={stopGesture}
    onMouseDown={stopGesture}
    onMouseEnter={stopGesture}
  >
    <SinceReviewMarkerCell
      witness={witness}
      colSpan={columns}
      onCompare={onCompare}
      onOpenSource={onOpenSource}
    />
  </PlaceRow>
);

export interface MoveIndexStatusBannerProps {
  isLoading?: boolean;
  isError?: boolean;
  limited?: boolean;
  complete?: boolean;
  skippedFiles?: number;
  skippedPaths?: readonly string[];
  errorMessage?: string | null;
  error?: unknown;
  onRetry?: () => void;
  onRefresh?: () => void;
}

export const UnifiedMoveMarkers = ({
  line,
  columns,
}: {
  line: DiffLine;
  columns: number;
}): ReactNode => {
  const moveContext = useMoveContext();
  if (!moveContext) return null;
  const sourceMoves =
    line.type === "del" && line.oldNumber !== null
      ? (moveContext.fileMoves.sources.get(line.oldNumber) ?? [])
      : [];
  const targetMoves =
    line.type === "add" && line.newNumber !== null
      ? (moveContext.fileMoves.targets.get(line.newNumber) ?? [])
      : [];
  const sinceWitnesses =
    line.type === "add" && line.newNumber !== null
      ? (moveContext.sinceReview?.get(line.newNumber) ?? [])
      : [];
  if (sourceMoves.length === 0 && targetMoves.length === 0 && sinceWitnesses.length === 0) {
    return null;
  }
  const groupedSources = groupSourceMoves(sourceMoves);
  const groupedTargets = groupTargetMoves(targetMoves);

  return (
    <>
      {groupedSources.map(({ primary, groupMoves }) => (
        <MoveMarkerRow
          key={`src-${getMoveGroup(primary)?.groupId ?? primary.id}`}
          move={primary}
          groupMoves={groupMoves}
          role="source"
          columns={columns}
          onCompare={moveContext.onCompare}
        />
      ))}
      {groupedTargets.map(({ primary, groupMoves }) => (
        <MoveMarkerRow
          key={`tgt-${getMoveGroup(primary)?.groupId ?? primary.id}`}
          move={primary}
          groupMoves={groupMoves}
          role="target"
          columns={columns}
          onCompare={moveContext.onCompare}
        />
      ))}
      {sinceWitnesses.map((witness) => (
        <SinceReviewMarkerRow
          key={`since-witness-${witness.id}`}
          witness={witness}
          columns={columns}
          onCompare={moveContext.onCompareSinceReview}
          onOpenSource={moveContext.onOpenSinceSource}
        />
      ))}
    </>
  );
};

/**
 * Split view: a source marker belongs to the left half and a target marker to the
 * right, so each sits in its own half of the row. A source and a target starting
 * on the same split row share one row.
 *
 * The detector claims each changed line for at most one move, and multi-endpoint
 * groups collapse to one marker, so each side has at most one marker per line.
 * Should that ever break, extra markers pair up (the i-th source beside the i-th
 * target) and stack, with the shorter side's half left empty — shown, not dropped.
 * An empty half over a side with no line takes the same sunken fill as the
 * placeholder cells beneath it. The move lane between the halves keeps its own
 * cell (`lane`), so an arrow passing the marker row is drawn in its column.
 */
export const SplitMoveMarkers = ({
  left,
  right,
  leftColumns,
  rightColumns,
  laneBoundary,
}: {
  left: DiffLine | null;
  right: DiffLine | null;
  /** Each side's span, without the move lane. */
  leftColumns: number;
  rightColumns: number;
  /**
   * The lane boundary the markers sit at (before the pair): the lane cell between the halves
   * draws the arrows crossing there. Undefined in a table without the lane.
   */
  laneBoundary?: number;
}): ReactNode => {
  const moveContext = useMoveContext();
  if (!moveContext) return null;
  const leftSourceMoves =
    left?.type === "del" && left.oldNumber !== null
      ? (moveContext.fileMoves.sources.get(left.oldNumber) ?? [])
      : [];
  const rightTargetMoves =
    right?.type === "add" && right.newNumber !== null
      ? (moveContext.fileMoves.targets.get(right.newNumber) ?? [])
      : [];
  const rightSinceWitnesses =
    right?.type === "add" && right.newNumber !== null
      ? (moveContext.sinceReview?.get(right.newNumber) ?? [])
      : [];

  if (
    leftSourceMoves.length === 0 &&
    rightTargetMoves.length === 0 &&
    rightSinceWitnesses.length === 0
  ) {
    return null;
  }
  const groupedSources = groupSourceMoves(leftSourceMoves);
  const groupedTargets = groupTargetMoves(rightTargetMoves);
  const rowCount = Math.max(groupedSources.length, groupedTargets.length);

  return (
    <>
      {Array.from({ length: rowCount }, (_, i) => {
        const source = groupedSources[i];
        const target = groupedTargets[i];
        const sourceKey = source
          ? (getMoveGroup(source.primary)?.groupId ?? source.primary.id)
          : "";
        const targetKey = target
          ? (getMoveGroup(target.primary)?.groupId ?? target.primary.id)
          : "";
        return (
          <PlaceRow
            key={`src-${sourceKey}|tgt-${targetKey}`}
            data-move-marker-row=""
            data-move-marker-split=""
            className={markerRowRecipe({ split: true })}
            onClick={stopGesture}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            {source ? (
              <MoveMarkerCell
                move={source.primary}
                groupMoves={source.groupMoves}
                role="source"
                colSpan={leftColumns}
                onCompare={moveContext.onCompare}
                split
              />
            ) : (
              <td
                colSpan={leftColumns}
                data-move-empty={left ? "plain" : "bare"}
                className={moveEmptyCellRecipe({ bare: !left })}
              />
            )}
            {laneBoundary !== undefined && <MoveLaneAcross boundary={laneBoundary} />}
            {target ? (
              <MoveMarkerCell
                move={target.primary}
                groupMoves={target.groupMoves}
                role="target"
                colSpan={rightColumns}
                onCompare={moveContext.onCompare}
                split
                splitSecond={Boolean(source)}
              />
            ) : (
              <td
                colSpan={rightColumns}
                data-move-empty={right ? "plain" : "bare"}
                className={moveEmptyCellRecipe({ bare: !right })}
              />
            )}
          </PlaceRow>
        );
      })}
      {rightSinceWitnesses.map((witness) => (
        <PlaceRow
          key={`since-split-${witness.id}`}
          data-move-marker-row=""
          data-move-marker-split=""
          className={markerRowRecipe({ split: true })}
          onClick={stopGesture}
          onMouseDown={stopGesture}
          onMouseEnter={stopGesture}
        >
          <td
            colSpan={leftColumns}
            data-move-empty={left ? "plain" : "bare"}
            className={moveEmptyCellRecipe({ bare: !left })}
          />
          {laneBoundary !== undefined && <MoveLaneAcross boundary={laneBoundary} />}
          <SinceReviewMarkerCell
            witness={witness}
            colSpan={rightColumns}
            onCompare={moveContext.onCompareSinceReview}
            onOpenSource={moveContext.onOpenSinceSource}
            split
          />
        </PlaceRow>
      ))}
    </>
  );
};

export const useMoveRowClass = (line: DiffLine | null | undefined): string => {
  const moveContext = useMoveContext();
  if (!moveContext || !line) return "";
  if (
    line.type === "del" &&
    line.oldNumber !== null &&
    moveContext.fileMoves.sourceRangeLines.has(line.oldNumber)
  ) {
    return " moved-code-source-line";
  }
  if (
    line.type === "add" &&
    line.newNumber !== null &&
    moveContext.fileMoves.targetRangeLines.has(line.newNumber)
  ) {
    return " moved-code-target-line";
  }
  return "";
};

export interface MoveFrameAttrs {
  "data-move-key"?: string;
  "data-move-frame"?: "top" | "bottom" | "both" | "mid";
}

const NO_FRAME_ATTRS: MoveFrameAttrs = {};

/** The data attributes `diff-canvas.css` draws a moved block's frame from, for one rendered row. */
export const useMoveFrameAttrs = (line: DiffLine | null | undefined): MoveFrameAttrs => {
  const moveContext = useMoveContext();
  if (!moveContext || !line) return NO_FRAME_ATTRS;
  const { frames } = moveContext.fileMoves;
  const edge = frames.source.get(line) ?? frames.target.get(line);
  if (!edge) return NO_FRAME_ATTRS;
  return {
    "data-move-key": edge.key,
    "data-move-frame":
      edge.top && edge.bottom ? "both" : edge.top ? "top" : edge.bottom ? "bottom" : "mid",
  };
};

/**
 * Hovering one end of a moved block lights the same block's other end, and anything else carrying
 * the hovered `data-move-key` under `root` (frames now, any later keyed element too).
 *
 * Driven by one stylesheet rule this pane owns, not per-element writes: on each move transition
 * the rule's text is set to `[data-move-pane="<pane>"] [data-move-key="<key>"] { --move-hover: 1 }`
 * (cleared on leave), and diff-canvas.css draws the hovered state from `--move-hover`. That is
 * O(1) JavaScript work per transition however large the pane is (a folder pane mounts many
 * sections; the browser still restyles the keyed elements), needs no registry of mounted elements, and an element that mounts later with the hovered key (the
 * virtualizer bringing the other end into view) matches the rule the moment it appears. The
 * `data-move-pane` scope keeps one pane's hover out of another pane showing the same move.
 * Imperative from one delegated listener, never React state.
 */
export const useMoveHoverPairing = (root: RefObject<HTMLElement | null>): void => {
  const pane = useId();
  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    el.setAttribute("data-move-pane", pane);
    // Created on the first hover: a pane nobody hovers a move in adds nothing to the document.
    let style: HTMLStyleElement | null = null;
    // The key currently lit. Tracked here, not read back from the DOM, so a hovered cell that
    // unmounts or changes key (no pointerout ever fires for it) is cleared on the next pointerover.
    let active: string | null = null;
    const keyOf = (target: EventTarget | null): string | null => {
      const cell = target instanceof Element ? target.closest("[data-move-key]") : null;
      return cell?.getAttribute("data-move-key") ?? null;
    };
    const clear = (): void => {
      if (active === null) return;
      active = null;
      if (style) style.textContent = "";
      el.removeAttribute("data-move-hovering");
    };
    const light = (key: string): void => {
      active = key;
      if (!style) {
        style = document.createElement("style");
        style.setAttribute("data-move-hover-rule", pane);
        document.head.append(style);
      }
      style.textContent = `[data-move-pane="${CSS.escape(pane)}"] [data-move-key="${CSS.escape(key)}"] { --move-hover: 1; }`;
      // While a move is hovered, the other moves' arrows dim (diff-canvas.css).
      el.setAttribute("data-move-hovering", "");
    };
    const onOver = (event: PointerEvent): void => {
      const key = keyOf(event.target);
      if (key === active) return;
      if (key === null) clear();
      else light(key);
    };
    const onOut = (event: PointerEvent): void => {
      const key = keyOf(event.target);
      if (key === null || key !== active) return;
      // Staying lit needs the pointer to land on the same move inside this pane: the same move in
      // another pane is that pane's hover, and its listener lights it there.
      const next = event.relatedTarget;
      const staysHere = next instanceof Node && el.contains(next) && keyOf(next) === key;
      if (!staysHere) clear();
    };
    el.addEventListener("pointerover", onOver);
    el.addEventListener("pointerout", onOut);
    return () => {
      el.removeEventListener("pointerover", onOver);
      el.removeEventListener("pointerout", onOut);
      el.removeAttribute("data-move-pane");
      el.removeAttribute("data-move-hovering");
      style?.remove();
    };
  }, [root, pane]);
};

export function formatLimitedMessage(
  skippedPaths: readonly string[] = [],
  skippedFiles = 0,
): string {
  if (skippedPaths.length === 0) {
    return "Move analysis stopped early, so some moves may be missing.";
  }

  const total = Math.max(skippedFiles, skippedPaths.length);

  if (total === 1) {
    return `Move analysis stopped early — ${skippedPaths[0]} wasn't scanned, so moves involving it may be missing.`;
  }

  if (total <= 3 && skippedPaths.length === total) {
    if (total === 2) {
      return `Move analysis stopped early — ${skippedPaths[0]} and ${skippedPaths[1]} weren't scanned, so moves involving them may be missing.`;
    }
    return `Move analysis stopped early — ${skippedPaths[0]}, ${skippedPaths[1]}, and ${skippedPaths[2]} weren't scanned, so moves involving them may be missing.`;
  }

  const namedCount = Math.min(2, skippedPaths.length);
  const named = skippedPaths.slice(0, namedCount);
  const remaining = total - namedCount;

  const filesList =
    named.length === 1
      ? `${named[0]} and ${remaining} more`
      : `${named[0]}, ${named[1]}, and ${remaining} more`;

  return `Move analysis stopped early — ${filesList} weren't scanned, so moves involving them may be missing.`;
}

/**
 * Displays index loading, error, or incomplete/limited coverage status.
 */
export const MoveIndexStatusBanner = ({
  isLoading,
  isError,
  limited,
  complete,
  skippedFiles = 0,
  skippedPaths = [],
  errorMessage,
  error,
  onRetry,
  onRefresh,
}: MoveIndexStatusBannerProps): ReactNode => {
  if (isLoading && !isError) {
    return (
      <div
        data-move-status="loading"
        className={moveStatusBannerRecipe({ status: "loading" })}
        role="status"
      >
        <Spinner /> Checking for moved code…
      </div>
    );
  }

  if (isError) {
    const isSnapshot = isSnapshotChangedError(error);
    return (
      <div
        data-move-status="error"
        className={moveStatusBannerRecipe({ status: "error" })}
        role="status"
      >
        <span>
          {isSnapshot
            ? SNAPSHOT_CHANGED_NOTICE
            : `Moved code detection unavailable${errorMessage ? `: ${errorMessage}` : ""}`}
        </span>
        {isSnapshot ? (
          <SnapshotRefreshButton variant="default" size="sm" onClick={onRefresh} />
        ) : onRetry ? (
          <Button size="sm" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </div>
    );
  }

  if (complete === false) {
    return (
      <div
        data-move-status="loading"
        className={moveStatusBannerRecipe({ status: "loading" })}
        role="status"
      >
        <Spinner /> Move analysis is still running…
      </div>
    );
  }

  if (limited) {
    return (
      <div
        data-move-status="limited"
        className={moveStatusBannerRecipe({ status: "limited" })}
        role="status"
      >
        {formatLimitedMessage(skippedPaths, skippedFiles)}
      </div>
    );
  }

  return null;
};

type MovesRead = Pick<
  UseQueryResult<MovesResponse>,
  "data" | "error" | "isError" | "isPending" | "refetch"
>;

/** What there is to say of the moves of the scope on screen. */
const useMoveStatus = (movesQuery: MovesRead): MoveIndexStatusBannerProps => {
  const session = useConsumerSession();
  const scope = useUi((state) => state.scope);
  const revs = session ? scopeRevs(session, scope) : null;
  const isMovesDataCurrent = Boolean(
    movesQuery.data &&
    revs &&
    movesQuery.data.head === revs.head &&
    movesQuery.data.base === revs.base,
  );
  const currentMoves = isMovesDataCurrent ? movesQuery.data : undefined;

  return {
    isLoading: movesQuery.isPending || (movesQuery.data !== undefined && !isMovesDataCurrent),
    isError: movesQuery.isError,
    complete: currentMoves?.complete,
    limited: currentMoves?.limited,
    skippedFiles: currentMoves?.skippedFiles,
    skippedPaths: currentMoves?.skippedPaths,
    errorMessage: movesQuery.error?.message,
    error: movesQuery.error,
    onRetry: () => {
      void movesQuery.refetch();
    },
  };
};

/**
 * Scope-wide move status banner that automatically subscribes to useMoves query
 * and renders MoveIndexStatusBanner.
 */
export const MoveStatusBanner = ({
  enabled: _enabled = true,
}: {
  enabled?: boolean;
} = {}): ReactNode => (
  <MoveIndexStatusBanner {...useMoveStatus(useContext(FolderMovesContext).movesQuery)} />
);

const markClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  // There with nothing in it too: what comes and goes here moves nothing.
  width: "iconXs",
  height: "[20px]",
});

const markPopupClass = css({ maxWidth: "[360px]" });

/**
 * The same in the room of an icon, over a page whose lines nothing may push down: that it is being
 * looked for, or a button for what went wrong or is missing.
 */
export const MoveStatusMark = (): ReactNode => {
  const status = useMoveStatus(useMoves());
  const isRunning = !status.isError && (status.isLoading || status.complete === false);
  const words = "Checking for moved code…";
  return (
    <span className={markClass} data-move-mark="">
      {isRunning ? (
        <Tooltip content={words}>
          <span role="status" aria-label={words}>
            <Spinner />
          </span>
        </Tooltip>
      ) : (
        (status.isError || status.limited === true) && (
          <Popover.Root>
            <Popover.Trigger
              render={
                <IconButton
                  variant="ghost"
                  size="xs"
                  icon={<TriangleAlert size={14} aria-hidden="true" />}
                  aria-label={
                    status.isError ? "Moved code is not known" : "Some moved code may be missing"
                  }
                />
              }
            />
            <Popover.Portal>
              <Popover.Positioner side="bottom" align="end">
                <Popover.Popup className={markPopupClass}>
                  <MoveIndexStatusBanner {...status} />
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        )
      )}
    </span>
  );
};
