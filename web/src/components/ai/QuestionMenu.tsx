// What else can be done with a question, or with all of them, behind ⋯.
import type { ReactNode } from "react";
import { MoreHorizontal, Trash2 } from "lucide-react";
import { css } from "styled-system/css";

import {
  IconButton,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
} from "@/ui";

const menuLayerClass = css({ zIndex: "popoverLayer" });

export const QuestionMenu = ({
  label,
  item,
  isBusy,
  onPick,
}: {
  label: string;
  /** The one thing in it, which deletes. */
  item: string;
  isBusy: boolean;
  onPick: () => void;
}): ReactNode => (
  <MenuRoot>
    <MenuTrigger
      render={
        <IconButton
          variant="ghost"
          size="sm"
          icon={<MoreHorizontal size={14} aria-hidden="true" />}
          aria-label={label}
        />
      }
    />
    <MenuPortal>
      <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
        <MenuPopup tone="pop">
          <MenuItem
            tone="danger"
            icon={<Trash2 size={14} aria-hidden="true" />}
            label={item}
            disabled={isBusy}
            onClick={onPick}
          />
        </MenuPopup>
      </MenuPositioner>
    </MenuPortal>
  </MenuRoot>
);
