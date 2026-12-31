// Which file, revision and line a rendered code cell shows, read from the
// attributes its row and table carry.
import type { Side } from "@purr/api-types";

/**
 * Where a code cell sits: a PR diff (`DiffPane`), a file at a revision
 * (`BlobPane`), or a commit's diff (`CommitViewer`). Each renders its table's
 * identity as attributes (see `cellLocationOf`).
 */
export type DefinitionSurface = "diff" | "blob" | "commit";

/** A code cell's file, side, line and revision, and the repository and diff it belongs to. */
export interface CellLocation {
  surface: DefinitionSurface;
  path: string;
  side: Side;
  line: number;
  commit: string;
  repoPath?: string;
  diffOid?: string;
  parent?: string;
}

/** A line number an attribute carries, or null for none. */
export const positiveLine = (raw: string | null): number | null => {
  const line = Number(raw);
  return raw !== null && Number.isInteger(line) && line >= 1 ? line : null;
};

const repoOfTable = (table: HTMLElement): { repoPath?: string } =>
  table.dataset.repo ? { repoPath: table.dataset.repo } : {};

export const cellLocationOf = (cell: HTMLElement): CellLocation | null => {
  if (cell.classList.contains("md-prose-cell")) return null;
  const table = cell.closest<HTMLElement>("table");
  if (!table || table.classList.contains("md-diff-table")) return null;

  const rev = table.dataset.rev;
  if (rev) {
    const line = positiveLine(cell.getAttribute("data-line"));
    const path = table.dataset.path ?? "";
    if (line === null || !path) return null;
    return { surface: "blob", path, side: "RIGHT", line, commit: rev, ...repoOfTable(table) };
  }

  const row = cell.closest("tr");
  if (!row || table.dataset.path === undefined) return null;
  const cellSide = cell.getAttribute("data-side");
  const lineKey =
    (cellSide === "LEFT"
      ? row.getAttribute("data-left-key")
      : cellSide === "RIGHT"
        ? row.getAttribute("data-right-key")
        : (row.getAttribute("data-right-key") ?? row.getAttribute("data-left-key"))) ?? null;
  if (!lineKey) return null;
  const side: Side = lineKey.startsWith("LEFT:") ? "LEFT" : "RIGHT";
  const line = Number(lineKey.slice(side.length + 1));
  if (!Number.isInteger(line) || line < 1) return null;
  const path =
    (side === "LEFT" ? table.dataset.oldPath || table.dataset.path : table.dataset.path) ?? "";
  if (!path) return null;
  const diffOid = table.dataset.diffOid || table.dataset.commit;
  if (diffOid) {
    const parent = table.dataset.parent || undefined;
    return {
      surface: "commit",
      path,
      side,
      line,
      commit: side === "LEFT" ? (parent ?? `${diffOid}^`) : diffOid,
      ...repoOfTable(table),
      diffOid,
      ...(parent ? { parent } : {}),
    };
  }
  const commit =
    side === "LEFT" ? table.dataset.revLeft || "base" : table.dataset.revRight || "head";
  return { surface: "diff", path, side, line, commit };
};
