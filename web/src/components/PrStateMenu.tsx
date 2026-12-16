// The PR details popover's State badge, opening the state changes the server offers
// (`PrChecksPayload.stateActions`). "Ready for review" is the merge box's, where it unblocks the
// merge: this menu offers the rest. With nothing to offer, the badge is a plain badge.

import type { ReactNode } from "react";
import type { StateAction } from "@purr/api-types";
import {
  ChevronDown,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
} from "lucide-react";
import { css } from "styled-system/css";

import { setPrClosed, setPrDraft } from "../actions.ts";
import { prStageKey, useInflight } from "../lib/inflight.ts";
import { selectDescribedPr, useUi } from "../store.ts";
import {
  Badge,
  type BadgeTone,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
} from "@/ui";

/**
 * The menu's entries in the order shown, each with its icon, copy and action. Closing is
 * destructive (it ends the PR's review and notifies its people): red, as on GitHub.
 */
const ITEMS: readonly {
  action: Exclude<StateAction, "mark-ready">;
  label: string;
  icon: ReactNode;
  tone?: "danger";
  run: () => Promise<void>;
}[] = [
  {
    action: "convert-to-draft",
    label: "Convert to draft",
    icon: <GitPullRequestDraft size={14} aria-hidden="true" />,
    run: () => setPrDraft(true),
  },
  {
    action: "close",
    label: "Close pull request",
    icon: <GitPullRequestClosed size={14} aria-hidden="true" />,
    tone: "danger",
    run: () => setPrClosed(true),
  },
  {
    action: "reopen",
    label: "Reopen pull request",
    icon: <GitPullRequest size={14} aria-hidden="true" />,
    run: () => setPrClosed(false),
  },
];

const triggerClass = css({
  display: "inline-flex",
  alignItems: "center",
  padding: "0",
  border: "none",
  borderRadius: "full",
  background: "transparent",
  color: "inherit",
  font: "[inherit]",
  cursor: "pointer",
  "&:hover:not(:disabled), &[data-popup-open]": {
    filter: "[brightness(0.94)]",
  },
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "px",
  },
  "&:disabled": {
    cursor: "default",
    opacity: "0.55",
  },
});

const menuLayerClass = css({
  zIndex: "popoverLayer",
});

const popupClass = css({
  minWidth: "[180px]",
});

export interface PrStateMenuProps {
  label: string;
  tone: BadgeTone;
  /** What the server offers now; absent before the first checks read. */
  stateActions: readonly StateAction[] | undefined;
}

export const PrStateMenu = ({ label, tone, stateActions }: PrStateMenuProps): ReactNode => {
  const pr = useUi(selectDescribedPr);
  const busy = useInflight(pr ? prStageKey(pr) : null);
  const items = ITEMS.filter((item) => stateActions?.includes(item.action));
  if (items.length === 0) return <Badge tone={tone}>{label}</Badge>;
  return (
    <MenuRoot>
      <MenuTrigger
        className={triggerClass}
        disabled={busy}
        data-pr-state-menu=""
        aria-label={`Change state (${label})`}
      >
        <Badge tone={tone}>
          {label}
          <ChevronDown size={11} aria-hidden="true" />
        </Badge>
      </MenuTrigger>
      <MenuPortal>
        <MenuPositioner side="bottom" align="start" sideOffset={6} className={menuLayerClass}>
          <MenuPopup className={popupClass}>
            {items.map((item) => (
              <MenuItem
                key={item.action}
                icon={item.icon}
                label={item.label}
                tone={item.tone}
                onClick={() => void item.run()}
              />
            ))}
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
};
