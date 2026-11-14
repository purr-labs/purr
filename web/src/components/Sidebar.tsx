import { useEffect, useMemo, type CSSProperties, type ReactNode, type RefObject } from "react";

import {
  setFileFilterQuery,
  toggleFileFilterCase,
  toggleFileFilterRegex,
  useUi,
} from "../store.ts";
import { cx } from "../lib/cx.ts";
import { pathFilterError } from "../lib/files.ts";
import type { UsePaneResizeResult } from "../lib/usePaneResize.ts";
import { CommitRail } from "./CommitRail.tsx";
import { FileList, FileToolsRow } from "./FilePane.tsx";
import { SearchIcon } from "./icons.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { matchesShortcut, shortcutText, withShortcut } from "../lib/shortcuts.ts";
import styles from "./Sidebar.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

try {
  localStorage.removeItem("purr.railHeight");
} catch {
  // Ignore blocked/unavailable localStorage
}

export interface SidebarProps {
  sidebarRef?: RefObject<HTMLElement | null>;
  style?: CSSProperties;
  splitHandleProps?: UsePaneResizeResult["handleProps"];
}

const filterSyntaxHelp = (): string =>
  `Fuzzy by default: spaces and / split into path segments matched in order (s/c/a matches src/common/Actions.tsx), and a single term matches anywhere in the path. Toggle .* (${shortcutText("filter.regex")}) for a JavaScript regex (slashes unescaped, e.g. ^web/src/.*\\.tsx$) and Aa (${shortcutText("filter.matchCase")}) to match case.`;

export const Sidebar = ({ sidebarRef, style, splitHandleProps }: SidebarProps): ReactNode => {
  const filter = useUi((state) => state.filter);
  const filterError = useMemo(() => pathFilterError(filter), [filter]);

  useEffect(() => {
    try {
      localStorage.removeItem("purr.railHeight");
    } catch {
      // Ignore blocked/unavailable localStorage
    }
  }, []);

  return (
    <aside className={cx("sidebar sb-sidebar", styles["sidebar"])} ref={sidebarRef} style={style}>
      <CommitRail />
      {splitHandleProps && (
        <div
          className={cx("sidebar-split-handle", styles["sidebar-split-handle"])}
          aria-label="Resize the commit list"
          title="Drag to resize (double-click to reset)"
          {...splitHandleProps}
        />
      )}
      <FileToolsRow />
      <FileList />
      <div className={cx("sb-foot", styles["sb-foot"])}>
        <span
          className={cx("sb-search", styles["sb-search"])}
          data-invalid={filterError !== null ? "true" : undefined}
        >
          <SearchIcon />
          <input
            {...NO_AUTOCORRECT}
            id="file-filter"
            type="search"
            placeholder={filter.regex ? "Filter files (regex)" : "Filter files (s/c/a)"}
            aria-label="Filter files"
            aria-invalid={filterError !== null}
            title={filterError ? `Invalid regex: ${filterError}` : undefined}
            value={filter.query}
            onChange={(event) => setFileFilterQuery(event.target.value)}
            onKeyDown={(event) => {
              if (matchesShortcut(event, "filter.matchCase")) {
                event.preventDefault();
                toggleFileFilterCase();
              } else if (matchesShortcut(event, "filter.regex")) {
                event.preventDefault();
                toggleFileFilterRegex();
              }
            }}
          />
          <span className={styles["sb-search-toggles"]} role="group" aria-label="Filter options">
            <Tooltip
              content={
                filter.caseSensitive
                  ? `Match case (on) — ${shortcutText("filter.matchCase")}`
                  : withShortcut("Match case", "filter.matchCase")
              }
            >
              <button
                type="button"
                className={cx(
                  styles["sb-search-toggle"],
                  filter.caseSensitive && styles["sb-search-toggle-active"],
                )}
                aria-label="Match case"
                aria-pressed={filter.caseSensitive}
                onMouseDown={(event) => event.preventDefault()}
                onClick={toggleFileFilterCase}
              >
                Aa
              </button>
            </Tooltip>
            <Tooltip
              content={
                filter.regex
                  ? `Use regular expression (on) — ${shortcutText("filter.regex")}`
                  : withShortcut("Use regular expression", "filter.regex")
              }
            >
              <button
                type="button"
                className={cx(
                  styles["sb-search-toggle"],
                  styles["sb-search-toggle-mono"],
                  filter.regex && styles["sb-search-toggle-active"],
                )}
                aria-label="Use regular expression"
                aria-pressed={filter.regex}
                onMouseDown={(event) => event.preventDefault()}
                onClick={toggleFileFilterRegex}
              >
                .*
              </button>
            </Tooltip>
          </span>
        </span>
        <Tooltip content={filterSyntaxHelp()}>
          <button
            type="button"
            className={styles["sb-filter-help"]}
            aria-label="Filter syntax help"
          >
            ?
          </button>
        </Tooltip>
      </div>
    </aside>
  );
};
