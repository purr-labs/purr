import { useEffect, type CSSProperties, type ReactNode, type RefObject } from "react";

import { useUi } from "../store.ts";
import { cx } from "../lib/cx.ts";
import type { UsePaneResizeResult } from "../lib/usePaneResize.ts";
import { CommitRail } from "./CommitRail.tsx";
import { FileList, FileToolsRow } from "./FilePane.tsx";
import { SearchIcon } from "./icons.tsx";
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

export const Sidebar = ({ sidebarRef, style, splitHandleProps }: SidebarProps): ReactNode => {
  const filter = useUi((state) => state.filter);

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
        <span className={cx("sb-search", styles["sb-search"])}>
          <SearchIcon />
          <input
            {...NO_AUTOCORRECT}
            id="file-filter"
            type="search"
            placeholder="Filter files (s/c/a)"
            value={filter}
            onChange={(event) => useUi.setState({ filter: event.target.value })}
          />
        </span>
      </div>
    </aside>
  );
};
