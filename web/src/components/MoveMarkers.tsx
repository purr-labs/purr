import { createContext, useContext, type MouseEventHandler, type ReactNode } from "react";
import type { CodeMove, DiffLine } from "@purr/api-types";
import { ArrowRightLeft, Check } from "lucide-react";
import { jumpToMoveLocation } from "../actions.ts";
import { getMoveGroup, type FileMoves } from "../lib/movedCode.ts";
import { PlaceRow } from "../lib/placeKeeper.ts";
import type { MoveCoverageInfo } from "../lib/moveReview.ts";
import { scopeRevs } from "../lib/scope.ts";
import { useMoves, useSession } from "../queries.ts";
import { useUi } from "../store.ts";
import { Spinner } from "./Spinner.tsx";
import { Menu } from "../ui/Menu/Menu.tsx";

export interface MoveContextValue {
  fileMoves: FileMoves;
  onCompare: (move: CodeMove, opener: HTMLElement | null) => void;
  base: string;
  head: string;
  coverageFor?: (move: CodeMove) => MoveCoverageInfo;
  allMoves?: readonly CodeMove[];
}

export const MoveContext = createContext<MoveContextValue | null>(null);
export const useMoveContext = (): MoveContextValue | null => useContext(MoveContext);

export const formatLocation = (loc: { path: string; startLine: number; endLine: number }): string =>
  `${loc.path}:${loc.startLine}–${loc.endLine}`;

export const formatDestinations = (
  targets: Array<{ path: string; startLine: number; endLine: number }>,
  maxVisible = 2,
): string => {
  if (targets.length === 0) return "";
  if (targets.length === 1) return formatLocation(targets[0]!);
  if (targets.length === 2) {
    return `${formatLocation(targets[0]!)}, ${formatLocation(targets[1]!)}`;
  }
  if (targets.length <= maxVisible) {
    return targets.map(formatLocation).join(", ");
  }
  const shown = targets.slice(0, maxVisible).map(formatLocation).join(", ");
  const remaining = targets.length - maxVisible;
  return `${shown}, and ${remaining} more`;
};

export const formatSources = (
  sources: Array<{ path: string; startLine: number; endLine: number }>,
  maxVisible?: number,
): string => {
  if (sources.length === 0) return "";
  if (sources.length === 1) return formatLocation(sources[0]!);
  if (maxVisible !== undefined && sources.length > maxVisible) {
    const shown = sources.slice(0, maxVisible).map(formatLocation).join(", ");
    const remaining = sources.length - maxVisible;
    return `${shown}, and ${remaining} more`;
  }
  return sources.map(formatLocation).join(", ");
};

export const formatTogetherWith = (
  siblingSources: Array<{ path: string }>,
  maxVisible = 1,
): string => {
  if (siblingSources.length === 0) return "";
  if (siblingSources.length === 1) {
    return `together with ${siblingSources[0]!.path}`;
  }
  const shown = siblingSources
    .slice(0, maxVisible)
    .map((s) => s.path)
    .join(", ");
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
    className={`move-marker-row move-${role}`}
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
}

const MoveMarkerCell = ({
  move,
  role,
  colSpan,
  onCompare,
  groupMoves,
}: MoveMarkerCellProps): ReactNode => {
  const isSource = role === "source";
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

  let infoText: string;
  let badgeText: string;
  let badgeKind: "exact" | "edited" = move.kind;

  if (!isCopyGroup) {
    infoText = isSource
      ? `Moved to ${otherEndpoint.path}:${otherEndpoint.startLine}–${otherEndpoint.endLine}`
      : `Moved from ${otherEndpoint.path}:${otherEndpoint.startLine}–${otherEndpoint.endLine}`;
    badgeText = move.kind === "exact" ? "Moved unchanged" : "Moved with changes";
  } else if (!isFanIn) {
    // Fan-out copy group (groupRole === "source")
    if (isSource) {
      const targets = allGroupMoves.map((m) => m.target);
      infoText = `Copied to ${formatDestinations(targets)}`;
      badgeText = move.kind === "exact" ? "Copied unchanged" : "Copied with changes";
    } else {
      // Destination block: notes that the block also exists elsewhere
      const otherTargets = allGroupMoves.filter((m) => m.id !== move.id).map((m) => m.target);
      const alsoNote =
        otherTargets.length === 1
          ? `also in ${otherTargets[0]!.path}`
          : otherTargets.length > 1
            ? `also in ${otherTargets.length} other places`
            : "";
      const fromStr = `${move.source.path}:${move.source.startLine}–${move.source.endLine}`;
      infoText = `Copied from ${fromStr}${alsoNote ? ` (${alsoNote})` : ""}`;
      badgeText = move.kind === "exact" ? "Copied unchanged" : "Copied with changes";
    }
  } else {
    // Fan-in consolidation group (groupRole === "target")
    if (role === "target") {
      // Pivot at target: verdict naming all sources
      const sources = allGroupMoves.map((m) => m.source);
      infoText = `Consolidated from ${formatSources(sources)}`;
      const allExact = allGroupMoves.every((m) => m.kind === "exact");
      badgeKind = allExact ? "exact" : "edited";
      badgeText = allExact ? "Consolidated unchanged" : "Consolidated with changes";
    } else {
      // Leaf at source: naming target and sibling source(s)
      const otherSources = allGroupMoves.filter((m) => m.id !== move.id).map((m) => m.source);
      const togetherWith = formatTogetherWith(otherSources);
      infoText = `Consolidated into ${formatLocation(move.target)}${togetherWith ? `, ${togetherWith}` : ""}`;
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
        let chipModifier = "";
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

        chip = (
          <span
            className={`move-review-chip move-review-chip-${chipModifier}`}
            title={accessibleLabel}
            aria-label={accessibleLabel}
            role="status"
            onClick={stopGesture}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            <span className="move-review-chip-icon" aria-hidden="true">
              {icon}
            </span>
            <span className="move-review-chip-text">{chipText}</span>
          </span>
        );
      }
    } else {
      // Group-level review status
      if (coverage.totalCovered > 0) {
        let chipText = "";
        let chipModifier = "";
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

        chip = (
          <span
            className={`move-review-chip move-review-chip-${chipModifier}`}
            title={accessibleLabel}
            aria-label={accessibleLabel}
            role="status"
            onClick={stopGesture}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            <span className="move-review-chip-icon" aria-hidden="true">
              {icon}
            </span>
            <span className="move-review-chip-text">{chipText}</span>
          </span>
        );
      }
    }
  }

  let actionsNode: ReactNode = null;

  if (!isCopyGroup) {
    actionsNode = (
      <div className="move-marker-actions">
        <button
          type="button"
          className="btn btn-sm move-action-btn"
          onClick={(e) => {
            stopGesture(e);
            onCompare(move, e.currentTarget);
          }}
          onMouseDown={stopGesture}
          onMouseEnter={stopGesture}
        >
          Compare
        </button>
        <button
          type="button"
          className="btn btn-sm move-action-btn"
          onClick={(e) => {
            stopGesture(e);
            jumpToMoveLocation(otherEndpoint, otherSide);
          }}
          onMouseDown={stopGesture}
          onMouseEnter={stopGesture}
        >
          {navLabel}
        </button>
      </div>
    );
  } else if (!isFanIn) {
    // Fan-out copy group (groupRole === "source")
    if (isSource) {
      // Choice of destination for Compare and Go-to
      actionsNode = (
        <div className="move-marker-actions">
          <Menu.Root>
            <Menu.Trigger
              className="btn btn-sm move-action-btn"
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Compare ▾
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
              className="btn btn-sm move-action-btn"
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Go to destination ▾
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
        <div className="move-marker-actions">
          <button
            type="button"
            className="btn btn-sm move-action-btn"
            onClick={(e) => {
              stopGesture(e);
              onCompare(move, e.currentTarget);
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Compare
          </button>
          <button
            type="button"
            className="btn btn-sm move-action-btn"
            onClick={(e) => {
              stopGesture(e);
              jumpToMoveLocation(move.source, "LEFT");
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Go to source
          </button>
        </div>
      );
    }
  } else {
    // Fan-in consolidation group (groupRole === "target")
    if (role === "target") {
      // Choice of source for Compare and Go-to
      actionsNode = (
        <div className="move-marker-actions">
          <Menu.Root>
            <Menu.Trigger
              className="btn btn-sm move-action-btn"
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Compare ▾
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
              className="btn btn-sm move-action-btn"
              onClick={stopGesture}
              onMouseDown={stopGesture}
              onMouseEnter={stopGesture}
            >
              Go to source ▾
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
        <div className="move-marker-actions">
          <button
            type="button"
            className="btn btn-sm move-action-btn"
            onClick={(e) => {
              stopGesture(e);
              onCompare(move, e.currentTarget);
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Compare
          </button>
          <button
            type="button"
            className="btn btn-sm move-action-btn"
            onClick={(e) => {
              stopGesture(e);
              jumpToMoveLocation(move.target, "RIGHT");
            }}
            onMouseDown={stopGesture}
            onMouseEnter={stopGesture}
          >
            Go to destination
          </button>
        </div>
      );
    }
  }

  return (
    <td colSpan={colSpan} className="move-marker-cell" data-move-id={move.id} data-move-role={role}>
      <div className="move-marker-content">
        <span className="move-marker-icon" aria-hidden="true">
          ↷
        </span>
        <span className="move-marker-text">{infoText}</span>
        <span className={`move-badge move-badge-${badgeKind}`}>{badgeText}</span>
        {chip}
        {actionsNode}
      </div>
    </td>
  );
};

export interface MoveIndexStatusBannerProps {
  isLoading?: boolean;
  isError?: boolean;
  limited?: boolean;
  complete?: boolean;
  skippedFiles?: number;
  skippedPaths?: readonly string[];
  errorMessage?: string | null;
  onRetry?: () => void;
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
  if (sourceMoves.length === 0 && targetMoves.length === 0) return null;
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
 * placeholder cells beneath it.
 */
export const SplitMoveMarkers = ({
  left,
  right,
  leftColumns,
  rightColumns,
}: {
  left: DiffLine | null;
  right: DiffLine | null;
  leftColumns: number;
  rightColumns: number;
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
  if (leftSourceMoves.length === 0 && rightTargetMoves.length === 0) return null;
  const groupedSources = groupSourceMoves(leftSourceMoves);
  const groupedTargets = groupTargetMoves(rightTargetMoves);
  const rowCount = Math.max(groupedSources.length, groupedTargets.length);

  return Array.from({ length: rowCount }, (_, i) => {
    const source = groupedSources[i];
    const target = groupedTargets[i];
    const sourceKey = source ? (getMoveGroup(source.primary)?.groupId ?? source.primary.id) : "";
    const targetKey = target ? (getMoveGroup(target.primary)?.groupId ?? target.primary.id) : "";
    return (
      <PlaceRow
        key={`src-${sourceKey}|tgt-${targetKey}`}
        className="move-marker-row move-marker-row-split"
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
          />
        ) : (
          <td
            colSpan={leftColumns}
            className={left ? "move-marker-empty" : "move-marker-empty move-marker-empty-bare"}
          />
        )}
        {target ? (
          <MoveMarkerCell
            move={target.primary}
            groupMoves={target.groupMoves}
            role="target"
            colSpan={rightColumns}
            onCompare={moveContext.onCompare}
          />
        ) : (
          <td
            colSpan={rightColumns}
            className={right ? "move-marker-empty" : "move-marker-empty move-marker-empty-bare"}
          />
        )}
      </PlaceRow>
    );
  });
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
  onRetry,
}: MoveIndexStatusBannerProps): ReactNode => {
  if (isLoading) {
    return (
      <div className="move-index-status move-loading" role="status">
        <Spinner /> Checking for moved code…
      </div>
    );
  }

  if (isError) {
    return (
      <div className="move-index-status move-error" role="status">
        <span>
          Moved code detection unavailable
          {errorMessage ? `: ${errorMessage}` : ""}
        </span>
        {onRetry ? (
          <button type="button" className="btn btn-sm move-action-btn" onClick={onRetry}>
            Retry
          </button>
        ) : null}
      </div>
    );
  }

  if (complete === false) {
    return (
      <div className="move-index-status move-loading" role="status">
        <Spinner /> Move analysis is still running…
      </div>
    );
  }

  if (limited) {
    return (
      <div className="move-index-status move-limited" role="status">
        {formatLimitedMessage(skippedPaths, skippedFiles)}
      </div>
    );
  }

  return null;
};

/**
 * Scope-wide move status banner that automatically subscribes to useMoves query
 * and renders MoveIndexStatusBanner.
 */
export const MoveStatusBanner = ({
  enabled = true,
}: {
  enabled?: boolean;
} = {}): ReactNode => {
  const movesQuery = useMoves({ enabled });
  const session = useSession().data;
  const scope = useUi((state) => state.scope);
  const revs = session ? scopeRevs(session, scope) : null;
  const isMovesDataCurrent = Boolean(
    movesQuery.data &&
    revs &&
    movesQuery.data.head === revs.head &&
    movesQuery.data.base === revs.base,
  );
  const currentMoves = isMovesDataCurrent ? movesQuery.data : undefined;

  return (
    <MoveIndexStatusBanner
      isLoading={movesQuery.isPending || (movesQuery.data !== undefined && !isMovesDataCurrent)}
      isError={movesQuery.isError}
      complete={currentMoves?.complete}
      limited={currentMoves?.limited}
      skippedFiles={currentMoves?.skippedFiles}
      skippedPaths={currentMoves?.skippedPaths}
      errorMessage={movesQuery.error?.message}
      onRetry={() => {
        void movesQuery.refetch();
      }}
    />
  );
};
