import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import { css, cva } from "styled-system/css";
import { Menu } from "@/ui";

import { pushDismissible } from "../lib/dismissStack.ts";

const triggerRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    paddingBlock: "0",
    paddingInline: "2",
    borderRadius: "sm",
    height: "[20px]",
    whiteSpace: "nowrap",
    maxWidth: "[280px]",
    overflow: "hidden",
    textOverflow: "ellipsis",
    border: "none",
    background: "transparent",
    color: "text",
    font: "[inherit]",
    fontSize: "caption",
    cursor: "pointer",
    "&:hover, &[data-state='open']": {
      background: "control.bg",
      color: "text",
    },
  },
  variants: {
    wide: {
      true: {
        maxWidth: "[220px]",
      },
      false: {},
    },
  },
  defaultVariants: {
    wide: false,
  },
});

const contentPathClass = css({
  fontFamily: "mono",
  fontSize: "caption",
  flex: "[1 1 auto]",
  minWidth: "[0]",
  overflow: "hidden",
  whiteSpace: "nowrap",
  textOverflow: "ellipsis",
});

const caretWrapClass = css({
  display: "inline-flex",
  alignItems: "center",
  paddingInlineStart: "1",
  flex: "none",
});

const caretClass = css({
  display: "inline-block",
  width: "[0]",
  height: "[0]",
  borderLeftWidth: "[3px]",
  borderLeftStyle: "solid",
  borderLeftColor: "transparent",
  borderRightWidth: "[3px]",
  borderRightStyle: "solid",
  borderRightColor: "transparent",
  borderTopWidth: "[4px]",
  borderTopStyle: "solid",
  borderTopColor: "text.muted",
});

/* The crumb menus open over the sheet: the Positioner is the positioned
   element, so the layer goes on it (the Popup's own z-index does not lift
   it out of the sheet). */
const menuLayerClass = css({
  zIndex: "popoverLayer",
});

const menuPopupClass = css({
  borderRadius: "md",
  padding: "2",
  minWidth: "[220px]",
  maxHeight: "[360px]",
  overflowY: "auto",
  zIndex: "hovercard",
  fontSize: "caption",
  color: "text",
  outline: "[none]",
});

const menuLabelClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
});

const menuCheckClass = css({
  width: "[14px]",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "small",
  color: "accent",
});

const menuSeparatorClass = css({
  background: "hairline.soft",
});

const menuHintClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  fontSize: "small",
  color: "text.muted",
});

export interface CrumbMenuItem {
  key: string;
  label: ReactNode;
  icon?: ReactNode;
  checked?: boolean;
}

export interface SearchCrumbMenuProps {
  ariaLabel: string;
  icon: ReactNode;
  text: ReactNode;
  wide?: boolean;
  heading?: string;
  hint?: string;
  items: readonly CrumbMenuItem[];
  onChoose: (key: string) => void;
}

const CHECK_MARK = <Check size={12} aria-hidden="true" />;
export const SearchCrumbMenu = ({
  ariaLabel,
  icon,
  text,
  wide,
  heading,
  hint,
  items,
  onChoose,
}: SearchCrumbMenuProps): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => {
      setOpen(false);
      triggerRef.current?.focus();
    });
  }, [open]);

  const hasCheck = items.some((item) => item.checked !== undefined);

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        ref={triggerRef}
        className={triggerRecipe({ wide: Boolean(wide) })}
        aria-label={ariaLabel}
      >
        {icon}
        <span className={contentPathClass}>{text}</span>
        <span className={caretWrapClass}>
          <span className={caretClass} />
        </span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="start" sideOffset={4} className={menuLayerClass}>
          <Menu.Popup
            className={menuPopupClass}
            onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
              if (event.key === "Tab") {
                event.preventDefault();
                setOpen(false);
                triggerRef.current?.focus();
              }
            }}
          >
            {heading !== undefined && <div className={menuLabelClass}>{heading}</div>}
            {items.map((item) => (
              <Menu.Item
                key={item.key}
                data-checked={item.checked ? "" : undefined}
                onClick={() => {
                  onChoose(item.key);
                  setOpen(false);
                }}
              >
                {hasCheck && (
                  <span className={menuCheckClass}>{item.checked ? CHECK_MARK : null}</span>
                )}
                {item.icon}
                <span className={item.icon ? contentPathClass : undefined}>{item.label}</span>
              </Menu.Item>
            ))}
            {hint !== undefined && (
              <>
                <Menu.Separator className={menuSeparatorClass} />
                <div className={menuHintClass}>{hint}</div>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
