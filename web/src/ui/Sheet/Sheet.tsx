import {
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Dialog } from "@base-ui/react";
import { X } from "lucide-react";
import { cx, sva } from "styled-system/css";
import { useDismissible } from "../../lib/dismissStack.ts";
import { focusableIn, useFocusTrap } from "../../lib/focusTrap.ts";
import { shouldCancelNestedClose } from "../surface.ts";

export const sheetRecipe = sva({
  slots: ["backdrop", "popup", "head", "title", "closeBtn", "keys"],
  base: {
    backdrop: {
      position: "fixed",
      inset: "0",
      background: "backdrop",
      zIndex: "backdrop",
    },
    popup: {
      position: "fixed",
      top: "[var(--sheet-top, var(--toolbar-h))]",
      // oxlint-disable-next-line @pandacss/prefer-token -- viewport centering offset, not a spacing token
      left: "[50%]",
      transform: "[translateX(-50%)]",
      width: "[640px]",
      maxWidth: "[calc(100vw - 32px)]",
      maxHeight: "[calc(100vh - var(--toolbar-h) - 24px)]",
      borderTopLeftRadius: "none",
      borderTopRightRadius: "none",
      borderBottomLeftRadius: "lg",
      borderBottomRightRadius: "lg",
      boxShadow: "pop",
      background: "bg.raised",
      borderInlineWidth: "1px",
      borderBottomWidth: "1px",
      borderTopWidth: "0",
      borderStyle: "solid",
      borderColor: "hairline",
      zIndex: "sheet",
      overflowX: "hidden",
      overflowY: "hidden",
      display: "flex",
      flexDirection: "column",
      boxSizing: "border-box",
      transition: "[opacity 150ms ease-out, transform 150ms ease-out]",
    },
    head: {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      paddingBlock: "4.5",
      paddingInline: "5.5",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    closeBtn: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      background: "transparent",
      border: "none",
      color: "text.muted",
      cursor: "pointer",
      font: "[inherit]",
      paddingBlock: "2",
      paddingInline: "4",
      borderRadius: "control",
      "&:hover": {
        background: "control.bg",
        color: "text",
      },
    },
    keys: {
      display: "flex",
      gap: "5.5",
      paddingBlock: "4",
      paddingInline: "5.5",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "hairline",
      fontSize: "small",
      color: "text.muted",
    },
  },
  variants: {
    variant: {
      drop: {},
      help: {
        popup: {
          display: "grid",
          gridTemplateColumns: "[max-content 1fr]",
          rowGap: "5.5",
          width: "[600px]",
          maxHeight: "[min(64vh, 560px)]",
          overflowY: "auto",
          scrollbarGutter: "stable",
          paddingTop: "0",
          paddingBottom: "6",
          paddingInline: "7",
          top: "[calc({sizes.toolbarH} + {spacing.5})]",
          borderTopLeftRadius: "lg",
          borderTopRightRadius: "lg",
          borderBottomLeftRadius: "lg",
          borderBottomRightRadius: "lg",
          borderTopWidth: "1px",
        },
      },
      settings: {
        popup: {
          width: "[480px]",
          maxHeight: "[min(80vh, 720px)]",
          overflowY: "auto",
          scrollbarGutter: "stable",
          paddingTop: "0",
          paddingBottom: "6",
          paddingInline: "6",
          display: "flex",
          flexDirection: "column",
          minHeight: "[0]",
          gap: "6",
          top: "[calc({sizes.toolbarH} + {spacing.5})]",
          borderTopLeftRadius: "lg",
          borderTopRightRadius: "lg",
          borderBottomLeftRadius: "lg",
          borderBottomRightRadius: "lg",
          borderTopWidth: "1px",
        },
      },
      // Near the whole viewport below the toolbar, at a fixed height its content can fill: an
      // expanded preview (an HTML artifact's frame) rather than a form.
      large: {
        popup: {
          width: "[calc(100vw - 48px)]",
          maxWidth: "[calc(100vw - 48px)]",
          height: "[calc(100vh - var(--toolbar-h) - 24px)]",
          minHeight: "[0]",
        },
      },
      review: {
        popup: {
          left: "auto",
          right: "6",
          transform: "none",
          width: "[480px]",
          overflowY: "auto",
          overflowX: "hidden",
          minHeight: "[0]",
        },
      },
    },
  },
  defaultVariants: {
    variant: "drop",
  },
});

export type SheetVariant = "drop" | "help" | "settings" | "review" | "large";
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

  const classes = sheetRecipe({ variant });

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
            data-sheet-backdrop=""
            className={classes.backdrop}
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
          data-variant={variant}
          className={cx(classes.popup, className)}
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
  const classes = sheetRecipe();
  return (
    <header className={cx(classes.head, className)}>
      {typeof title === "string" ? (
        <div role="heading" aria-level={3} className={classes.title}>
          {title}
        </div>
      ) : (
        title
      )}
      {children}
      {onClose && (
        <button type="button" aria-label="Close" onClick={onClose} className={classes.closeBtn}>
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
  const classes = sheetRecipe();
  return <footer className={cx(classes.keys, className)}>{children}</footer>;
}
