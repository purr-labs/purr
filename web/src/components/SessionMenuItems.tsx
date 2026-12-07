import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { css } from "styled-system/css";

import { pushDismissible } from "../lib/dismissStack.ts";
import { samePrRef } from "../lib/hash.ts";
import { hasDetails, prLabel } from "../lib/prRef.ts";
import { TAB_GROUP_COLOR_CONFIG } from "../lib/tabGroupColors.ts";
import type { TabGroup, TabGroupColor, TabGroupRecord } from "../lib/tabGroups.ts";
import {
  addTabsToGroup,
  closeMergedAndClosed,
  closeTabsInGroup,
  createTabGroup,
  deleteTabGroup,
  moveGroup,
  removeTabFromGroup,
  stopFollowingBranch,
  stopFollowingTitle,
  toast,
} from "../store.ts";
import { Menu } from "@/ui";

import type { PrTab } from "../lib/prRef.ts";
const groupColorDotClass = css({
  width: "[8px]",
  height: "[8px]",
  borderRadius: "full",
  flexShrink: "[0]",
  background: "[var(--group-dot, {colors.text.muted})]",
});

export const GroupColorDot = ({ color }: { color: TabGroupColor | undefined }): ReactNode => {
  const dotColor = color ? TAB_GROUP_COLOR_CONFIG[color].dot : "var(--text-muted)";
  return (
    <span
      className={groupColorDotClass}
      data-group-color={color ?? "none"}
      style={{ "--group-dot": dotColor }}
      aria-hidden="true"
    />
  );
};

type MenuItemClickEvent = Parameters<NonNullable<ComponentProps<typeof Menu.Item>["onClick"]>>[0];

export interface AddToGroupItemsProps {
  groups: readonly TabGroupRecord[];
  onSelect: (group: TabGroupRecord, event: MenuItemClickEvent) => void;
}

export const AddToGroupItems = ({ groups, onSelect }: AddToGroupItemsProps): ReactNode => (
  <>
    {groups.map((group) => (
      <Menu.Item
        key={group.id}
        icon={<GroupColorDot color={group.color} />}
        onClick={(event) => onSelect(group, event)}
      >
        {group.name}
      </Menu.Item>
    ))}
  </>
);

export const AddToGroupMenuSection = ({ groups, onSelect }: AddToGroupItemsProps): ReactNode => (
  <Menu.Group>
    <Menu.GroupLabel>Add to group</Menu.GroupLabel>
    <AddToGroupItems groups={groups} onSelect={onSelect} />
  </Menu.Group>
);

const copyMenuText = (value: string, successMessage: string): void => {
  let clipboard: Clipboard | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  if (!clipboard) {
    toast("Could not copy");
    return;
  }
  void clipboard
    .writeText(value)
    .then(() => toast(successMessage))
    .catch(() => toast("Could not copy"));
};

export interface SessionRowMenuItemsProps {
  tab: PrTab;
  tabTitle: string | undefined;
  headRefName?: string;
  tabGroups: readonly TabGroupRecord[];
  isInCustomGroup: boolean;
  /** True when `tab` is already open in `tabs` (default `true`). When `false`
   * (e.g. an unopened Browse row), offers `Open in background`, calls
   * `onEnsureOpen` before group mutations, and omits `Close session`. */
  isOpenSession?: boolean;
  onEnsureOpen?: () => void;
  onClose?: () => void;
}

export const SessionRowMenuItems = ({
  tab,
  tabTitle,
  headRefName,
  tabGroups,
  isInCustomGroup,
  isOpenSession = true,
  onEnsureOpen,
  onClose,
}: SessionRowMenuItemsProps): ReactNode => {
  const key = tab.locator;
  const fullRef = prLabel(tab);
  // A tab still opening has no name yet: nothing that copies or saves one is offered until it does.
  const named = hasDetails(tab);
  const availableGroups = tabGroups.filter((g) => !g.keys.includes(key));

  return (
    <>
      {!isOpenSession && onEnsureOpen && (
        <>
          <Menu.Item
            onClick={(event) => {
              event.stopPropagation();
              onEnsureOpen();
              toast(`Opened ${fullRef} in background`);
            }}
          >
            Open in background
          </Menu.Item>
          <Menu.Separator />
        </>
      )}
      {availableGroups.length > 0 && (
        <>
          <AddToGroupMenuSection
            groups={availableGroups}
            onSelect={(group, event) => {
              event.stopPropagation();
              onEnsureOpen?.();
              addTabsToGroup(group.id, [key]);
              if (!isOpenSession) toast(`Added to ${group.name}`);
            }}
          />
          <Menu.Separator />
        </>
      )}
      {isInCustomGroup && (
        <Menu.Item
          onClick={(event) => {
            event.stopPropagation();
            removeTabFromGroup(key);
          }}
        >
          Remove from group
        </Menu.Item>
      )}
      <Menu.Item
        disabled={!named}
        onClick={(event) => {
          event.stopPropagation();
          onEnsureOpen?.();
          createTabGroup([key], tabTitle ?? fullRef);
          if (!isOpenSession) toast("Created group");
        }}
      >
        New group with this PR
      </Menu.Item>
      <Menu.Separator />
      {headRefName && (
        <Menu.Item
          onClick={(event) => {
            event.stopPropagation();
            copyMenuText(headRefName, "Copied branch name");
          }}
        >
          Copy branch name
        </Menu.Item>
      )}
      <Menu.Item
        disabled={!named}
        onClick={(event) => {
          event.stopPropagation();
          copyMenuText(fullRef, `Copied ${fullRef}`);
        }}
      >
        Copy PR reference
      </Menu.Item>
      {isOpenSession && onClose && (
        <>
          <Menu.Separator />
          <Menu.Item
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
          >
            Close session
          </Menu.Item>
        </>
      )}
    </>
  );
};

export interface CustomGroupMenuItemsProps {
  group: TabGroup;
  activePr: PrTab | null;
  onEdit: () => void;
  onActivateTab: (tab: PrTab) => void;
}

export const CustomGroupMenuItems = ({
  group,
  activePr,
  onEdit,
  onActivateTab,
}: CustomGroupMenuItemsProps): ReactNode => (
  <>
    <Menu.Item onClick={onEdit}>Rename & Color…</Menu.Item>
    {group.tabs.length > 0 && (
      <Menu.Item
        onClick={() => {
          const currentActiveInGroup = group.tabs.findIndex((t) => samePrRef(t, activePr));
          const nextTab = group.tabs[(currentActiveInGroup + 1) % group.tabs.length];
          if (nextTab) onActivateTab(nextTab);
        }}
      >
        Next in group
      </Menu.Item>
    )}
    <Menu.Item onClick={() => group.id && moveGroup(group.id, "up")}>Move group up</Menu.Item>
    <Menu.Item onClick={() => group.id && moveGroup(group.id, "down")}>Move group down</Menu.Item>
    <Menu.Item onClick={() => group.id && closeMergedAndClosed(group.id)}>
      Sweep merged & closed
    </Menu.Item>
    <Menu.Item onClick={() => group.id && closeTabsInGroup(group.id)}>Close all in group</Menu.Item>
    {group.branch && (
      <Menu.Item onClick={() => group.id && stopFollowingBranch(group.id)}>
        Stop following branch
      </Menu.Item>
    )}
    {group.title && (
      <Menu.Item onClick={() => group.id && stopFollowingTitle(group.id)}>
        Stop following title
      </Menu.Item>
    )}
    <Menu.Separator />
    <Menu.Item onClick={() => group.id && deleteTabGroup(group.id)}>Ungroup (keep tabs)</Menu.Item>
  </>
);

export const StackGroupMenuItems = ({ groupKey }: { groupKey: string }): ReactNode => (
  <>
    <Menu.Item onClick={() => moveGroup(groupKey, "up")}>Move stack up</Menu.Item>
    <Menu.Item onClick={() => moveGroup(groupKey, "down")}>Move stack down</Menu.Item>
    <Menu.Item onClick={() => closeTabsInGroup(groupKey)}>Close all in stack</Menu.Item>
    <Menu.Item onClick={() => closeMergedAndClosed(groupKey)}>Sweep merged & closed</Menu.Item>
  </>
);

export interface SessionSubmenuProps {
  triggerClassName?: string;
  triggerAriaLabel?: string;
  triggerPart?: string;
  triggerChildren: ReactNode;
  side?: "top" | "bottom";
  sideOffset?: number;
  children: ReactNode;
}

export const SessionSubmenu = ({
  triggerClassName,
  triggerAriaLabel,
  triggerPart,
  triggerChildren,
  side = "bottom",
  sideOffset = 4,
  children,
}: SessionSubmenuProps): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => {
      setOpen(false);
      triggerRef.current?.focus();
    });
  }, [open]);

  return (
    <Menu.Root open={open} onOpenChange={setOpen} modal={false}>
      <Menu.Trigger
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-label={triggerAriaLabel}
        {...(triggerPart ? { "data-sessions-part": triggerPart } : {})}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !open) {
            event.preventBaseUIHandler();
          }
        }}
      >
        {triggerChildren}
      </Menu.Trigger>
      {open && (
        <Menu.Portal>
          <Menu.Positioner align="end" side={side} sideOffset={sideOffset}>
            <Menu.Popup tone="pop">{children}</Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      )}
    </Menu.Root>
  );
};
