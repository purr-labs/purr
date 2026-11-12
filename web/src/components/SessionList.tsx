import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ArchiveX, ArrowUpDown, ChevronDown, Layers } from "lucide-react";
import { useQuery } from "@tanstack/react-query";

import { openPr } from "../actions.ts";
import { cx } from "../lib/cx.ts";
import { unseenSessionCount } from "../lib/sessionRow.ts";
import { groupTabs } from "../lib/tabGroups.ts";
import { useStripViewerLogin } from "../queries.ts";
import { activityQuery } from "../queries/activity.ts";
import {
  addTabsToGroup,
  autoGroupNow,
  closeMergedAndClosed,
  closeTab,
  createTabGroup,
  prTabKey,
  sortTabs,
  useUi,
} from "../store.ts";
import { Menu } from "../ui/Menu/Menu.tsx";
import { GroupEditor, SessionLedger } from "./SessionLedger.tsx";
import { AddToGroupItems } from "./SessionMenuItems.tsx";
import styles from "./SessionList.module.css";

export const SessionList = (): ReactNode => {
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);
  const tabGroups = useUi((state) => state.tabGroups);
  const collapsedStackKeys = useUi((state) => state.collapsedStackKeys);
  const lastSeen = useUi((state) => state.lastSeen);
  const pr = useUi((state) => state.pr);
  const viewerLogin = useStripViewerLogin(tabs, pr ? prTabKey(pr) : null);
  const activityQueryOpts = useMemo(() => ({ ...activityQuery(tabs), enabled: false }), [tabs]);
  const activity = useQuery(activityQueryOpts).data;

  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);
  const [groupingOpen, setGroupingOpen] = useState(false);

  const displayTabs = useMemo(
    () =>
      groupTabs(tabs, identities, tabGroups, collapsedStackKeys).flatMap((group) =>
        group.collapsed ? [] : group.tabs,
      ),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );

  const handleToggleSelect = useCallback(
    (key: string, shiftKey: boolean): void => {
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastSelectedKey) {
          const allKeys = displayTabs.map(prTabKey);
          const fromIdx = allKeys.indexOf(lastSelectedKey);
          const toIdx = allKeys.indexOf(key);
          if (fromIdx !== -1 && toIdx !== -1) {
            const start = Math.min(fromIdx, toIdx);
            const end = Math.max(fromIdx, toIdx);
            for (let i = start; i <= end; i++) {
              const k = allKeys[i];
              if (k) next.add(k);
            }
            return next;
          }
        }
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      setLastSelectedKey(key);
    },
    [displayTabs, lastSelectedKey],
  );

  const activeSelectedKeys = useMemo(() => {
    if (selectedKeys.size === 0) return selectedKeys;
    const open = new Set(tabs.map(prTabKey));
    const filtered = new Set<string>();
    for (const key of selectedKeys) {
      if (open.has(key)) filtered.add(key);
    }
    return filtered.size === selectedKeys.size ? selectedKeys : filtered;
  }, [selectedKeys, tabs]);

  const selection = useMemo(
    () => ({ selectedKeys: activeSelectedKeys, onToggleSelect: handleToggleSelect }),
    [activeSelectedKeys, handleToggleSelect],
  );

  const handleAddToGroup = (groupId: string): void => {
    if (activeSelectedKeys.size === 0) return;
    addTabsToGroup(groupId, Array.from(activeSelectedKeys));
    setSelectedKeys(new Set());
  };

  const handleCloseSelected = (): void => {
    if (activeSelectedKeys.size === 0) return;
    for (const tab of tabs.filter((t) => activeSelectedKeys.has(prTabKey(t)))) {
      closeTab(tab);
    }
    setSelectedKeys(new Set());
  };

  if (tabs.length === 0) {
    return null;
  }

  const unseenCount = unseenSessionCount(tabs, activity, lastSeen, viewerLogin);

  return (
    <section className={cx("session-list", styles["list"])} aria-label="Open sessions">
      <div className={styles["head"]}>
        <h2 className={styles["heading"]}>
          Open sessions <span className={styles["count"]}>{tabs.length}</span>
        </h2>
        {unseenCount > 0 && (
          <span className={styles["summary"]}>
            <b>{unseenCount}</b> with new activity
          </span>
        )}
        <div className={styles["toolbar"]}>
          <button type="button" className={styles["action-btn"]} onClick={() => autoGroupNow()}>
            <Layers size={13} aria-hidden="true" />
            Auto-group now
          </button>
          <Menu.Root>
            <Menu.Trigger type="button" className={styles["action-btn"]}>
              <ArrowUpDown size={13} aria-hidden="true" />
              Sort by
              <ChevronDown size={12} aria-hidden="true" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                <Menu.Popup tone="pop">
                  <Menu.Item onClick={() => sortTabs("unread")}>Unread</Menu.Item>
                  <Menu.Item onClick={() => sortTabs("repo")}>Repo</Menu.Item>
                  <Menu.Item onClick={() => sortTabs("updated")}>Updated</Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
          <button
            type="button"
            className={styles["action-btn"]}
            onClick={() => closeMergedAndClosed()}
          >
            <ArchiveX size={13} aria-hidden="true" />
            Sweep closed
          </button>
        </div>
      </div>

      {activeSelectedKeys.size > 0 && (
        <div className={styles["selection-bar"]}>
          <span>{activeSelectedKeys.size} selected</span>
          <div className={styles["selection-actions"]}>
            <button
              type="button"
              className={styles["action-btn"]}
              onClick={() => setGroupingOpen(true)}
            >
              Group selected
            </button>
            {tabGroups.length > 0 && (
              <Menu.Root>
                <Menu.Trigger type="button" className={styles["action-btn"]}>
                  Add to group
                  <ChevronDown size={12} aria-hidden="true" />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner align="end" side="bottom" sideOffset={4}>
                    <Menu.Popup tone="pop">
                      <AddToGroupItems
                        groups={tabGroups}
                        onSelect={(g) => handleAddToGroup(g.id)}
                      />
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}
            <button type="button" className={styles["action-btn"]} onClick={handleCloseSelected}>
              Close selected
            </button>
            <button
              type="button"
              className={styles["action-btn"]}
              onClick={() => setSelectedKeys(new Set())}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {groupingOpen && (
        <GroupEditor
          ariaLabel="Group selected sessions"
          initialName=""
          initialColor="blue"
          saveLabel="Save group"
          onCancel={() => setGroupingOpen(false)}
          onSave={(name, color) => {
            if (activeSelectedKeys.size === 0) return;
            createTabGroup(
              Array.from(activeSelectedKeys),
              name.trim() || "New group",
              color ?? "blue",
            );
            setSelectedKeys(new Set());
            setGroupingOpen(false);
          }}
        />
      )}

      <SessionLedger
        variant="band"
        activePr={null}
        selection={selection}
        showUpdatedAge
        onActivatePr={openPr}
      />
    </section>
  );
};
