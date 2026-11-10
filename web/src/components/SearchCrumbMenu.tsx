import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import { Menu } from "@base-ui/react";

import { cx } from "../lib/cx.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import jb from "./JumpBar.module.css";
import styles from "./SearchCrumbMenu.module.css";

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
        className={cx("btn btn-quiet", jb["jb-seg-btn"], wide && jb["jb-commit-btn"])}
        aria-label={ariaLabel}
      >
        {icon}
        <span className="content-path">{text}</span>
        <span className={jb["jb-caret"]} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          className={styles["search-menu-layer"]}
        >
          <Menu.Popup
            className={jb["jb-menu"]}
            onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
              if (event.key === "Tab") {
                event.preventDefault();
                setOpen(false);
                triggerRef.current?.focus();
              }
            }}
          >
            {heading !== undefined && <div className={jb["jb-menu-lbl"]}>{heading}</div>}
            {items.map((item) => (
              <Menu.Item
                key={item.key}
                className={cx(jb["jb-menu-item"], item.checked && jb["checked"])}
                onClick={() => {
                  onChoose(item.key);
                  setOpen(false);
                }}
              >
                {hasCheck && (
                  <span className={jb["jb-menu-check"]}>{item.checked ? CHECK_MARK : null}</span>
                )}
                {item.icon}
                <span className={item.icon ? "content-path" : undefined}>{item.label}</span>
              </Menu.Item>
            ))}
            {hint !== undefined && (
              <>
                <Menu.Separator className={jb["jb-menu-sep"]} />
                <div className={jb["jb-menu-hint"]}>{hint}</div>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};
