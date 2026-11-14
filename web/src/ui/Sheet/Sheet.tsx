import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Dialog } from "@base-ui/react";
import { X } from "lucide-react";
import { cx } from "../../lib/cx.ts";
import { useDismissible } from "../../lib/dismissStack.ts";
import { focusableIn, useFocusTrap } from "../../lib/focusTrap.ts";
import { shouldCancelNestedClose } from "../surface.ts";
import styles from "./Sheet.module.css";

export type SheetVariant = "drop" | "help" | "settings" | "review";
export type SheetDismiss = "stack" | "keymap" | "none";
export type SheetTrap = "manual" | "none";

export interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variant?: SheetVariant;
  backdrop?: boolean;
  exclusiveModal?: boolean;
  initialFocus?: RefObject<HTMLElement | null> | HTMLElement | null;
  dismiss?: SheetDismiss;
  trap?: SheetTrap;
  restoreFocus?: boolean;
  children?: ReactNode;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-modal"?: boolean | "true" | "false";
  onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export function Sheet({
  open,
  onOpenChange,
  variant = "drop",
  backdrop = false,
  exclusiveModal = false,
  initialFocus,
  dismiss = "stack",
  trap = "none",
  restoreFocus = true,
  children,
  className,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledby,
  "aria-modal": ariaModal,
  onKeyDown,
}: SheetProps) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // House behavior: record active element when opening, restore on close
  useEffect(() => {
    if (open) {
      if (document.activeElement instanceof HTMLElement) {
        openerRef.current = document.activeElement;
      }
    } else if (restoreFocus && openerRef.current && document.contains(openerRef.current)) {
      openerRef.current.focus();
      openerRef.current = null;
    }
    return () => {
      if (restoreFocus && openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus();
        openerRef.current = null;
      }
    };
  }, [open, restoreFocus]);

  const setPopupRef = (node: HTMLDivElement | null): void => {
    popupRef.current = node;
    if (
      node &&
      open &&
      trap === "manual" &&
      !initialFocus &&
      !node.contains(document.activeElement)
    ) {
      focusableIn(node)[0]?.focus();
    }
  };

  // House behavior: dismiss stack integration (ref-backed so re-renders never
  // splice and re-push an outer sheet above a newer child overlay like @mention).
  useDismissible(open && dismiss === "stack", () => {
    onOpenChange(false);
  });

  // House behavior: manual focus trap
  useFocusTrap(popupRef, open && trap === "manual");

  return (
    <Dialog.Root
      open={open}
      modal={false}
      onOpenChange={(nextOpen, eventDetails) => {
        if (
          !nextOpen &&
          shouldCancelNestedClose(eventDetails, popupRef.current, {
            delegateEscape: dismiss === "stack" || dismiss === "none",
            ignoreFocusOut: true,
          })
        ) {
          eventDetails.cancel();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <Dialog.Portal>
        {backdrop && (
          <Dialog.Backdrop
            className={styles["sheet-backdrop"]}
            onClick={dismiss === "none" ? undefined : () => onOpenChange(false)}
          />
        )}
        <Dialog.Popup
          ref={setPopupRef}
          role="dialog"
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledby}
          aria-modal={ariaModal}
          data-exclusive-modal={exclusiveModal ? "" : undefined}
          // The library places initial focus; a second, effect-driven focus
          // here lost to it and landed on the first focusable instead.
          initialFocus={
            initialFocus
              ? "current" in initialFocus
                ? initialFocus
                : () => initialFocus
              : undefined
          }
          data-surface="sheet"
          className={cx(styles["sheet"], styles[variant], className)}
          onKeyDown={onKeyDown}
        >
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export interface SheetHeadProps {
  title: ReactNode;
  children?: ReactNode;
  className?: string;
  onClose?: () => void;
}

export function SheetHead({ title, children, className, onClose }: SheetHeadProps) {
  return (
    <header className={cx(styles["sheet-head"], className)}>
      {typeof title === "string" ? <h3 className={styles["sheet-title"]}>{title}</h3> : title}
      {children}
      {onClose && (
        <button
          type="button"
          aria-label="Close"
          onClick={onClose}
          className={styles["sheet-close-btn"]}
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </header>
  );
}

export interface SheetKeysProps {
  children?: ReactNode;
  className?: string;
}

export function SheetKeys({ children, className }: SheetKeysProps) {
  return <footer className={cx(styles["sheet-keys"], className)}>{children}</footer>;
}
