import { queryClient } from "../queryClient.ts";
import { useMemo } from "react";
import { useQuery, type DefaultError, type UseQueryOptions } from "@tanstack/react-query";
import type {
  DiffFile,
  DiffHunk,
  PrRefPayload,
  RangeViewPayload,
  SessionPayload,
  Side,
} from "@purr/api-types";
import { prCommitOf } from "@purr/scope";
import { mapLine } from "../lib/lineMap.ts";
import { leftCommitOf, parseScope, scopeRevs, type SessionWithRanges } from "../lib/scope.ts";
import { headPathOf, type BlobRef } from "../lib/threadPlacement.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { commentAnchorDisabledKey, commentAnchorKey, rangeDisabledKey } from "./keys.ts";
import { lineMapQuery } from "./linemap.ts";
import { opCommentProjectionQuery } from "./ops.ts";
import { rangeViewQuery } from "./range.ts";
import { useCachedSession, useSnapshotId } from "./session.ts";

export interface CommentAnchor {
  path: string;
  side: Side;
  line: number;
  startLine?: number;
  startSide?: Side;
  commit?: string;
}

export interface CommentAnchorTarget {
  side: Side;
  line: number;
  startLine?: number;
  startSide?: Side;
  rightStartLine?: number;
  revs?: { left: string; right: string; leftCommit: string | null };
}

export const BASELINE_PENDING_TOAST =
  "This scope's left side is still loading — try again in a moment";

export class BaselinePendingError extends Error {
  constructor() {
    super(BASELINE_PENDING_TOAST);
  }
}

/** The blob a composer row's line is numbered in, on the scope's diff. */
const composerBlob = (
  session: SessionWithRanges,
  scope: string,
  file: Pick<DiffFile, "path" | "oldPath">,
  side: Side,
  rowRevs?: { left: string; right: string },
): BlobRef | null => {
  const scoped = scopeRevs(session, scope);
  const revs = rowRevs ? { base: rowRevs.left, head: rowRevs.right } : scoped;
  if (side === "RIGHT") return file.path === null ? null : { rev: revs.head, path: file.path };
  if (revs.base === null) throw new BaselinePendingError();
  return file.oldPath === null ? null : { rev: revs.base, path: file.oldPath };
};

export const rowsAtHead = (
  session: Pick<SessionPayload, "head" | "base"> | undefined,
  scope: string,
  target: { revs?: { left: string; right: string } },
): boolean =>
  scope === "head" &&
  (target.revs === undefined ||
    session === undefined ||
    (target.revs.right === session.head && target.revs.left === session.base));

export const awaitsSinceBaseline = (
  session: SessionWithRanges | undefined,
  scope: string,
  side: Side,
): boolean =>
  side === "LEFT" &&
  session !== undefined &&
  parseScope(scope)?.kind === "since" &&
  scopeRevs(session, scope).base === null;

const anchorRevOf = (session: SessionPayload, rev: string): string | null =>
  rev === session.head || prCommitOf(session.commits, rev) === null ? null : rev;

export type CommentAnchorFile = Pick<DiffFile, "path" | "oldPath" | "displayPath"> & {
  hunks?: readonly DiffHunk[];
};

const rightAddedStartOf = (file: CommentAnchorFile, rightEndLine: number): number => {
  if (file.hunks && file.hunks.length > 0) {
    for (const hunk of file.hunks) {
      const idx = hunk.lines.findIndex(
        (l) => l.newNumber === rightEndLine && (l.type === "add" || l.type === "context"),
      );
      if (idx >= 0) {
        let start = rightEndLine;
        for (let i = idx; i >= 0; i--) {
          const line = hunk.lines[i]!;
          if (line.type === "add" && line.newNumber !== null) {
            start = line.newNumber;
          } else if (line.type === "context") {
            break;
          }
        }
        return start;
      }
    }
  }
  return rightEndLine;
};

const buildRightOnlyRange = (
  rightStart: number,
  rightEnd: number,
): { startLine?: number; startSide?: Side } =>
  rightStart < rightEnd ? { startLine: rightStart, startSide: "RIGHT" } : {};

export const resolveCommentAnchor = (
  pr: PrRefPayload,
  session: SessionWithRanges | undefined,
  scope: string,
  file: CommentAnchorFile,
  target: {
    side: Side;
    line: number;
    startLine?: number;
    startSide?: Side;
    rightStartLine?: number;
    revs?: { left: string; right: string; leftCommit: string | null };
  },
  options?: { snapshotId?: string; activeStep?: string | null },
): CommentAnchor | null | Promise<CommentAnchor | null> => {
  const scopePath = file.displayPath ?? "";
  const activeStep =
    options?.activeStep !== undefined ? options.activeStep : useUi.getState().activeStep;
  if (activeStep !== null && activeStep !== "residual") {
    if (!session || !scopePath) return null;
    const snapshotId = options?.snapshotId ?? session.snapshotId ?? "unbound";
    return queryClient
      .fetchQuery(
        opCommentProjectionQuery(
          pr,
          snapshotId,
          scope,
          activeStep,
          scopePath,
          target.side,
          target.line,
        ),
      )
      .then((proj) => {
        if (
          proj.supersededByResidual ||
          proj.projectedPath === null ||
          proj.projectedSide === null ||
          proj.projectedLine === null
        ) {
          return null;
        }
        const projectedFile: CommentAnchorFile = {
          path: proj.projectedPath,
          oldPath: proj.projectedPath,
          displayPath: proj.projectedPath,
        };
        const projectedTarget = {
          side: proj.projectedSide,
          line: proj.projectedLine,
        };
        return resolveCommentAnchor(pr, session, scope, projectedFile, projectedTarget, {
          snapshotId,
          activeStep: null,
        });
      })
      .catch(() => null);
  }
  const isCrossSide =
    target.startLine !== undefined &&
    target.startSide !== undefined &&
    target.startSide !== target.side;
  const rightFallbackStart = isCrossSide
    ? (target.rightStartLine ?? rightAddedStartOf(file, target.line))
    : undefined;
  const range =
    target.startLine === undefined
      ? {}
      : {
          startLine: target.startLine,
          ...(target.startSide === undefined ? {} : { startSide: target.startSide }),
        };

  if (rowsAtHead(session, scope, target)) {
    return { path: scopePath, side: target.side, line: target.line, ...range };
  }
  if (!session) return null;
  const headPath = headPathOf(session, scope, scopePath);
  const from = composerBlob(session, scope, file, target.side, target.revs);
  if (!from) return null;

  const sameSideRange =
    target.startLine === undefined
      ? {}
      : isCrossSide
        ? buildRightOnlyRange(rightFallbackStart ?? target.line, target.line)
        : { startLine: target.startLine };

  const resolveCommitRev = (): string | null => {
    const leftCommit =
      target.side !== "LEFT"
        ? null
        : target.revs
          ? target.revs.leftCommit
          : leftCommitOf(session, scope, from.path);
    return (
      anchorRevOf(session, from.rev) ??
      (leftCommit !== null && anchorRevOf(session, leftCommit) !== null ? leftCommit : null)
    );
  };

  const atCommit = (crossSideMappedStart?: number | null): CommentAnchor | null => {
    const commit = resolveCommitRev();
    if (commit === null) return null;
    if (isCrossSide && crossSideMappedStart !== undefined && crossSideMappedStart !== null) {
      return {
        path: from.path,
        side: "RIGHT",
        line: target.line,
        startLine: crossSideMappedStart,
        startSide: target.startSide,
        commit,
      };
    }
    return { path: from.path, side: "RIGHT", line: target.line, ...sameSideRange, commit };
  };

  const basePath = session.headFiles.find((entry) => entry.path === headPath)?.oldPath ?? headPath;

  const to: BlobRef =
    target.side === "RIGHT"
      ? { rev: session.head, path: headPath }
      : { rev: session.base, path: basePath };

  if (isCrossSide) {
    const startSide = target.startSide!;
    const fromStart = composerBlob(session, scope, file, startSide, target.revs);
    const toStart: BlobRef =
      startSide === "RIGHT"
        ? { rev: session.head, path: headPath }
        : { rev: session.base, path: basePath };

    const snapshotId = options?.snapshotId ?? session.snapshotId ?? "unbound";
    const mapOne = (src: BlobRef | null, dst: BlobRef, lineNum: number): Promise<number | null> => {
      if (!src) return Promise.resolve(null);
      if (src.rev === dst.rev && src.path === dst.path) return Promise.resolve(lineNum);
      return queryClient
        .fetchQuery({ ...lineMapQuery(pr, snapshotId, src, dst), staleTime: 0 })
        .then((m) =>
          m.status === "absent" ? null : m.status === "same" ? lineNum : mapLine(m.hunks, lineNum),
        );
    };

    if (
      fromStart &&
      fromStart.rev === toStart.rev &&
      fromStart.path === toStart.path &&
      from.rev === to.rev &&
      from.path === to.path
    ) {
      return {
        path: headPath,
        side: target.side,
        line: target.line,
        startLine: target.startLine,
        startSide,
      };
    }

    const fallbackRightStartLine = rightFallbackStart ?? target.line;
    return Promise.all([
      mapOne(fromStart, toStart, target.startLine!),
      mapOne(from, to, target.line),
      fallbackRightStartLine < target.line
        ? mapOne(from, to, fallbackRightStartLine)
        : Promise.resolve(null),
    ]).then(([mappedStart, mappedEnd, mappedRightStart]) => {
      if (mappedEnd === null) return atCommit(mappedStart);
      if (mappedStart === null) {
        const rightRange =
          mappedRightStart !== null ? buildRightOnlyRange(mappedRightStart, mappedEnd) : {};
        return { path: headPath, side: target.side, line: mappedEnd, ...rightRange };
      }
      return {
        path: headPath,
        side: target.side,
        line: mappedEnd,
        startLine: mappedStart,
        startSide,
      };
    });
  }

  const finish = (map: (n: number) => number | null): CommentAnchor | null => {
    const line = map(target.line);
    if (line === null) return atCommit();
    const side = target.side;
    if (target.startLine === undefined) return { path: headPath, side, line };
    const start = map(target.startLine);
    if (start === null || line - start !== target.line - target.startLine) return atCommit();
    for (let n = target.startLine + 1; n < target.line; n++) if (map(n) === null) return atCommit();
    return { path: headPath, side, line, startLine: start };
  };

  if (from.rev === to.rev && from.path === to.path) return finish((n) => n);
  const snapshotId = options?.snapshotId ?? session.snapshotId ?? "unbound";
  return queryClient
    .fetchQuery({ ...lineMapQuery(pr, snapshotId, from, to), staleTime: 0 })
    .then((map) =>
      finish(
        map.status === "absent"
          ? () => null
          : map.status === "same"
            ? (n) => n
            : (n) => mapLine(map.hunks, n),
      ),
    );
};

export const commentAnchorQuery = (
  pr: PrRefPayload,
  session: SessionWithRanges,
  scope: string,
  file: CommentAnchorFile,
  target: CommentAnchorTarget,
): QueryDef<CommentAnchor | null, DefaultError, ReturnType<typeof commentAnchorKey>> => {
  const snapshotId = session?.snapshotId ?? "unbound";
  const safeTarget = target ?? { side: "RIGHT" as const, line: 0 };
  const isCrossSide =
    safeTarget.startLine !== undefined &&
    safeTarget.startSide !== undefined &&
    safeTarget.startSide !== safeTarget.side;
  const derivedRightStart = isCrossSide
    ? (safeTarget.rightStartLine ??
      (file.hunks && file.hunks.length > 0 ? rightAddedStartOf(file, safeTarget.line) : undefined))
    : safeTarget.rightStartLine;
  const anchorFile = { path: file.path, oldPath: file.oldPath, displayPath: file.displayPath };
  const anchorTarget = {
    side: safeTarget.side,
    line: safeTarget.line,
    ...(safeTarget.startLine === undefined ? {} : { startLine: safeTarget.startLine }),
    ...(safeTarget.startSide === undefined ? {} : { startSide: safeTarget.startSide }),
    ...(derivedRightStart === undefined ? {} : { rightStartLine: derivedRightStart }),
    ...(safeTarget.revs === undefined ? {} : { revs: safeTarget.revs }),
  };
  const head = session?.head ?? null;
  const base = session ? (session.ranges?.[scope]?.left ?? scopeRevs(session, scope).base) : null;
  const activeStep = useUi.getState().activeStep;

  // oxlint-disable-next-line @tanstack/query/exhaustive-deps
  return defineQuery({
    class: "resolution",
    account: "local",
    queryKey: commentAnchorKey(
      pr,
      snapshotId,
      scope,
      head,
      base,
      anchorFile,
      anchorTarget,
      activeStep,
    ),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: (): Promise<CommentAnchor | null> =>
      Promise.resolve(
        resolveCommentAnchor(pr, session, scope, anchorFile, anchorTarget, {
          snapshotId,
          activeStep,
        }),
      ),
  });
};

const commentAnchorDisabledQueryOptions = {
  queryKey: commentAnchorDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<CommentAnchor | null> => Promise.resolve(null),
};

const rangeDisabledQueryOptions = {
  queryKey: rangeDisabledKey(),
  enabled: false,
  staleTime: Number.POSITIVE_INFINITY,
  queryFn: (): Promise<RangeViewPayload> => Promise.reject(new Error("no range")),
};

export const useCommentAnchor = (
  pr: PrRefPayload | null,
  scope: string,
  file: CommentAnchorFile,
  target: CommentAnchorTarget,
): CommentAnchor | null | undefined => {
  const session = useCachedSession(pr);
  const activeStep = useUi((state) => state.activeStep);
  const isIntermediateOp = activeStep !== null && activeStep !== "residual";
  const isHead = !isIntermediateOp && rowsAtHead(session, scope, target);
  const pending = awaitsSinceBaseline(session, scope, target.side);
  const snapshotId = useSnapshotId(pr, { enabled: false });

  const parsed = parseScope(scope);
  const isRangeOrSince = parsed?.kind === "since" || parsed?.kind === "range";
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const mode: "shown" | "hidden" = session?.mode ?? (hideWhitespace ? "hidden" : "shown");

  const rangeViewDef = useMemo(
    () =>
      pr && snapshotId !== undefined && isRangeOrSince
        ? rangeViewQuery(pr, snapshotId, scope, mode)
        : undefined,
    [pr, snapshotId, scope, mode, isRangeOrSince],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const rangeView = useQuery({
    ...(rangeViewDef ?? rangeDisabledQueryOptions),
    enabled: false,
  } as UseQueryOptions<RangeViewPayload>).data;

  const range = isRangeOrSince ? (rangeView ?? session?.ranges?.[scope] ?? null) : null;
  const hasRange = !isRangeOrSince || (range !== null && range.left !== null);

  const hasInputs = pr !== null && !isHead && !pending;
  const hasIdentity = hasInputs && snapshotId !== undefined && session !== undefined && hasRange;

  const sessionWithRange = useMemo(() => {
    if (!session || !hasIdentity) return undefined;
    if (isRangeOrSince && range) {
      return {
        ...session,
        ranges: { ...session.ranges, [scope]: range },
      };
    }
    return session;
  }, [session, hasIdentity, isRangeOrSince, range, scope]);

  const options = useMemo(() => {
    if (!sessionWithRange) {
      return commentAnchorDisabledQueryOptions;
    }
    const query = commentAnchorQuery(pr!, sessionWithRange, scope, file, target);
    return {
      ...query,
      enabled: hasIdentity,
    };
  }, [sessionWithRange, pr, scope, file, target, hasIdentity, activeStep]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<CommentAnchor | null>);
  if (isHead) {
    const resolved = pr ? resolveCommentAnchor(pr, session, scope, file, target) : null;
    if (resolved && !(resolved instanceof Promise)) return resolved;
    return {
      path: file.displayPath ?? "",
      side: target.side,
      line: target.line,
      ...(target.startLine === undefined ? {} : { startLine: target.startLine }),
      ...(target.startSide === undefined ? {} : { startSide: target.startSide }),
    };
  }
  if (pr !== null && !session) return null;
  return query.data;
};
