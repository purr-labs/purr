import type { FileView } from "@purr/api-types";
import {
  compilePathFilter,
  filesInScope,
  flatFileOrder,
  visibleFiles,
  type ActiveFileFilter,
  type FileSortMode,
  type SortDirection,
} from "./files.ts";
import { filesUnderDir } from "./folderView.ts";
import type { SessionWithRanges } from "./scope.ts";

export interface SectionOrderOptions {
  scope: string;
  filter: ActiveFileFilter;
  hideReviewed: boolean;
  fileSort: FileSortMode;
  fileSortDirection: SortDirection;
  groupByDirectory: boolean;
  dir: string;
  pinnedPaths?: ReadonlySet<string>;
  /** The files of the stop shown, in its order: with them, it is about these and not about `dir`. */
  stopPaths?: readonly string[];
}

/**
 * The files `paths` of a stop that the filter shows. A reviewed one stays, whatever "Hide reviewed"
 * says: it would leave the page under the reader the moment they mark it.
 */
export const stopFiles = (
  files: readonly FileView[],
  filter: ActiveFileFilter,
  paths: readonly string[],
): FileView[] => {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const compiled = compilePathFilter(filter);
  return paths.flatMap((path) => {
    const file = byPath.get(path);
    return file !== undefined && compiled.test(path) ? [file] : [];
  });
};

// `flatFileOrder` groups by directory the same way the sidebar's flat view and j/k
// (`orderedVisible` in actions.ts) do, so a folder-view document's section order agrees
// with both — otherwise size-sort's interleaving (reachable trivially via "View all")
// would show sections in an order j/k doesn't scroll monotonically through. (Tree mode
// already diverges from this pre-existing — out of scope here.)
export const sectionOrder = (session: SessionWithRanges, opts: SectionOrderOptions): FileView[] =>
  opts.stopPaths !== undefined
    ? stopFiles(filesInScope(session, opts.scope), opts.filter, opts.stopPaths)
    : filesUnderDir(
        flatFileOrder(
          visibleFiles(
            filesInScope(session, opts.scope),
            opts.filter,
            opts.hideReviewed,
            opts.fileSort,
            opts.fileSortDirection,
            opts.pinnedPaths,
          ),
          opts.groupByDirectory,
        ),
        opts.dir,
      );
