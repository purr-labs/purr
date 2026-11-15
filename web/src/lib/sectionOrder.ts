import type { FileView } from "@purr/api-types";
import {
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
}

// `flatFileOrder` groups by directory the same way the sidebar's flat view and j/k
// (`orderedVisible` in actions.ts) do, so a folder-view document's section order agrees
// with both — otherwise size-sort's interleaving (reachable trivially via "View all")
// would show sections in an order j/k doesn't scroll monotonically through. (Tree mode
// already diverges from this pre-existing — out of scope here.)
export const sectionOrder = (session: SessionWithRanges, opts: SectionOrderOptions): FileView[] =>
  filesUnderDir(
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
