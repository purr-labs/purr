import {
  createContext,
  forwardRef,
  useContext,
  useRef,
  type ElementType,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { Popover as BasePopover } from "@base-ui/react";

import { cx } from "../../lib/cx.ts";
import { isInsideSurface, hasOtherOpenSurface } from "../surface.ts";
import { Surface, type SurfaceTone } from "../Surface/Surface.tsx";
import styles from "./Popover.module.css";

interface PopoverContextValue {
  popupRef: RefObject<HTMLElement | null>;
}

const PopoverContext = createContext<PopoverContextValue | null>(null);

export interface PopoverRootProps extends BasePopover.Root.Props {
  guardNested?: boolean;
}

export type PopoverChangeEventDetails = BasePopover.Root.ChangeEventDetails;
// oxlint-disable-next-line @typescript-eslint/no-namespace
export namespace PopoverRoot {
  export type ChangeEventDetails = BasePopover.Root.ChangeEventDetails;
}

export function PopoverRoot({
  guardNested = false,
  modal = false,
  onOpenChange,
  children,
  ...props
}: PopoverRootProps): ReactElement {
  const popupRef = useRef<HTMLElement | null>(null);

  const handleOpenChange: NonNullable<BasePopover.Root.Props["onOpenChange"]> = (
    nextOpen,
    eventDetails,
  ) => {
    if (guardNested && !nextOpen && eventDetails) {
      if (eventDetails.reason === "outside-press") {
        const target = eventDetails.event.target;
        if (target instanceof Node && isInsideSurface(target)) {
          eventDetails.cancel();
          return;
        }
      }
      if (eventDetails.reason === "escape-key") {
        if (hasOtherOpenSurface(popupRef.current)) {
          eventDetails.cancel();
          return;
        }
      }
      if (eventDetails.reason === "focus-out") {
        const event = eventDetails.event;
        const related = event instanceof FocusEvent ? event.relatedTarget : null;
        if (related instanceof Node && isInsideSurface(related)) {
          eventDetails.cancel();
          return;
        }
      }
    }
    onOpenChange?.(nextOpen, eventDetails);
  };

  return (
    <PopoverContext.Provider value={{ popupRef }}>
      <BasePopover.Root
        modal={modal}
        onOpenChange={guardNested ? handleOpenChange : onOpenChange}
        {...props}
      >
        {children}
      </BasePopover.Root>
    </PopoverContext.Provider>
  );
}

export const PopoverTrigger = BasePopover.Trigger;
export const PopoverPortal = BasePopover.Portal;
export const PopoverClose = BasePopover.Close;

export interface PopoverPositionerProps extends BasePopover.Positioner.Props {}

export function PopoverPositioner({
  side = "bottom",
  sideOffset = 6,
  collisionPadding = 8,
  ...props
}: PopoverPositionerProps): ReactElement {
  return (
    <BasePopover.Positioner
      side={side}
      sideOffset={sideOffset}
      collisionPadding={collisionPadding}
      {...props}
    />
  );
}

export interface PopoverPopupProps extends BasePopover.Popup.Props {
  tone?: SurfaceTone;
  as?: ElementType;
}

export const PopoverPopup = forwardRef<HTMLElement, PopoverPopupProps>(function PopoverPopup(
  { tone = "pop", as, className, children, ...props },
  forwardedRef,
) {
  const ctx = useContext(PopoverContext);
  const handleRef = (node: HTMLElement | null): void => {
    if (ctx) {
      ctx.popupRef.current = node;
    }
    if (typeof forwardedRef === "function") {
      forwardedRef(node);
    } else if (forwardedRef) {
      forwardedRef.current = node;
    }
  };

  return (
    <BasePopover.Popup
      ref={handleRef}
      {...props}
      render={(popupProps: any) => {
        const popupClassName =
          typeof popupProps.className === "string" ? popupProps.className : undefined;
        const selfClassName = typeof className === "string" ? className : undefined;
        return (
          <Surface
            kind="popover"
            tone={tone}
            as={as}
            {...popupProps}
            className={cx(styles["popover"], popupClassName, selfClassName)}
          >
            {children}
          </Surface>
        );
      }}
    />
  );
});

export interface PopoverProps extends Omit<PopoverRootProps, "children"> {
  trigger?: ReactNode;
  anchor?: BasePopover.Positioner.Props["anchor"];
  side?: BasePopover.Positioner.Props["side"];
  align?: BasePopover.Positioner.Props["align"];
  sideOffset?: number;
  collisionPadding?: number;
  initialFocus?: BasePopover.Popup.Props["initialFocus"];
  finalFocus?: BasePopover.Popup.Props["finalFocus"];
  popupRef?: Ref<HTMLElement>;
  className?: string;
  role?: string;
  "aria-label"?: string;
  tone?: SurfaceTone;
  children?: ReactNode;
}

export function Popover({
  open,
  defaultOpen,
  onOpenChange,
  guardNested = false,
  modal = false,
  trigger,
  anchor,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  collisionPadding = 8,
  initialFocus,
  finalFocus,
  popupRef,
  className,
  role = "dialog",
  "aria-label": ariaLabel,
  tone = "pop",
  children,
  ...rootProps
}: PopoverProps): ReactElement {
  return (
    <PopoverRoot
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      guardNested={guardNested}
      modal={modal}
      {...rootProps}
    >
      {trigger && <PopoverTrigger render={(props) => <span {...props}>{trigger}</span>} />}
      <PopoverPortal>
        <PopoverPositioner
          anchor={anchor}
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
        >
          <PopoverPopup
            ref={popupRef}
            role={role}
            aria-label={ariaLabel}
            tone={tone}
            className={className}
            initialFocus={initialFocus}
            finalFocus={finalFocus}
          >
            {children}
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </PopoverRoot>
  );
}

Popover.Root = PopoverRoot;
Popover.Trigger = PopoverTrigger;
Popover.Portal = PopoverPortal;
Popover.Positioner = PopoverPositioner;
Popover.Popup = PopoverPopup;
Popover.Close = PopoverClose;
