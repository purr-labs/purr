import { useMemo, useState, type ReactNode } from "react";
import { ArchiveX, ArrowUpDown, ChevronDown, Layers } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { css } from "styled-system/css";
import { Box, HStack, Menu, Spacer } from "@/ui";

import { openPr } from "../actions.ts";
import { unseenSessionCount } from "../lib/sessionRow.ts";
import { groupTabs } from "../lib/tabGroups.ts";
import { useRangeSelection } from "../lib/useRangeSelection.ts";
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
import {
  BatchSelectionBar,
  GroupEditor,
  selectionBtnClass,
  SessionLedger,
} from "./SessionLedger.tsx";
import { AddToGroupItems } from "./SessionMenuItems.tsx";

const listClass = css({
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "lg",
  overflow: "hidden",
});

const headClass = css({
  display: "flex",
  alignItems: "center",
  gap: "5",
  minHeight: "[40px]",
  paddingTop: "2",
  paddingBottom: "2",
  paddingInlineStart: "5",
  paddingInlineEnd: "4",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline.soft",
});

const headingClass = css({
  display: "flex",
  alignItems: "baseline",
  gap: "3",
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
});

const countClass = css({
  fontWeight: "normal",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const summaryClass = css({
  fontSize: "caption",
  color: "text.muted",
  "& b": {
    color: "accent",
    fontWeight: "semibold",
  },
});

const actionBtnClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  height: "controlSm",
  paddingBlock: "0",
  paddingInline: "4",
  font: "[inherit]",
  fontSize: "caption",
  color: "text.muted",
  background: "transparent",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  borderRadius: "sm",
  cursor: "pointer",
  "&:hover, &:focus-visible, &[data-popup-open]": {
    color: "text",
    background: "control.bg",
    borderColor: "hairline",
  },
});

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

  const [groupingOpen, setGroupingOpen] = useState(false);

  const displayKeys = useMemo(
    () =>
      groupTabs(tabs, identities, tabGroups, collapsedStackKeys)
        .flatMap((group) => (group.collapsed ? [] : group.tabs))
        .map(prTabKey),
    [tabs, identities, tabGroups, collapsedStackKeys],
  );
  const openKeys = useMemo(() => new Set(tabs.map(prTabKey)), [tabs]);
  const {
    selectedKeys: activeSelectedKeys,
    toggleSelect,
    clearSelection,
  } = useRangeSelection(displayKeys, openKeys);

  const selection = useMemo(
    () => ({ selectedKeys: activeSelectedKeys, onToggleSelect: toggleSelect }),
    [activeSelectedKeys, toggleSelect],
  );

  const handleAddToGroup = (groupId: string): void => {
    if (activeSelectedKeys.size === 0) return;
    addTabsToGroup(groupId, Array.from(activeSelectedKeys));
    clearSelection();
  };

  const handleCloseSelected = (): void => {
    if (activeSelectedKeys.size === 0) return;
    for (const tab of tabs.filter((t) => activeSelectedKeys.has(prTabKey(t)))) {
      closeTab(tab);
    }
    clearSelection();
  };

  if (tabs.length === 0) {
    return null;
  }

  const unseenCount = unseenSessionCount(tabs, activity, lastSeen, viewerLogin);

  return (
    <Box css={{ paddingBottom: "6" }}>
      <section data-session-list="" className={listClass} aria-label="Open sessions">
        <div className={headClass}>
          <div role="heading" aria-level={2} className={headingClass}>
            Open sessions <span className={countClass}>{tabs.length}</span>
          </div>
          {unseenCount > 0 && (
            <span className={summaryClass}>
              <b>{unseenCount}</b> with new activity
            </span>
          )}
          <Spacer />
          <HStack gap="1">
            <button type="button" className={actionBtnClass} onClick={() => autoGroupNow()}>
              <Layers size={13} aria-hidden="true" />
              Auto-group now
            </button>
            <Menu.Root>
              <Menu.Trigger type="button" className={actionBtnClass}>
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
            <button type="button" className={actionBtnClass} onClick={() => closeMergedAndClosed()}>
              <ArchiveX size={13} aria-hidden="true" />
              Sweep closed
            </button>
          </HStack>
        </div>

        {activeSelectedKeys.size > 0 && (
          <BatchSelectionBar count={activeSelectedKeys.size} variant="flush">
            <button
              type="button"
              className={selectionBtnClass()}
              onClick={() => setGroupingOpen(true)}
            >
              Group selected
            </button>
            {tabGroups.length > 0 && (
              <Menu.Root>
                <Menu.Trigger type="button" className={selectionBtnClass()}>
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
            <button type="button" className={selectionBtnClass()} onClick={handleCloseSelected}>
              Close selected
            </button>
            <button
              type="button"
              className={selectionBtnClass(true)}
              onClick={() => {
                clearSelection();
                setGroupingOpen(false);
              }}
            >
              Cancel
            </button>
          </BatchSelectionBar>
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
              clearSelection();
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
    </Box>
  );
};
