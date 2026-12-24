import { forwardRef, useState, type ElementType, type ReactElement, type ReactNode } from "react";
import { Menu as BaseMenu } from "@base-ui/react";
import { Check } from "lucide-react";
import { cx, sva } from "styled-system/css";
import { useDismissible } from "../../lib/dismissStack.ts";
import { useDockCovered } from "../../lib/dockCovered.ts";
import { Surface, type SurfaceTone } from "../Surface/Surface.tsx";

const menuRecipe = sva({
  slots: [
    "popup",
    "item",
    "itemIcon",
    "itemLabel",
    "itemShortcut",
    "groupLabel",
    "separatorWrap",
    "separator",
    "indicator",
  ],
  base: {
    popup: {
      boxSizing: "border-box",
      padding: "2",
    },
    item: {
      display: "flex",
      alignItems: "center",
      gap: "3",
      paddingBlock: "2",
      paddingInline: "4",
      borderRadius: "sm",
      cursor: "pointer",
      userSelect: "none",
      outline: "[none]",
      border: "none",
      background: "transparent",
      color: "text",
      font: "[inherit]",
      width: "full",
      textAlign: "left",
      transition: "[none]",
      "&:hover, &:focus-visible, &[data-highlighted]": {
        background: "selection.quiet",
      },
      "&[data-checked]": {
        fontWeight: "medium",
      },
    },
    itemIcon: {
      flex: "none",
      display: "inline-flex",
      alignItems: "center",
    },
    itemLabel: {
      flex: "[1]",
    },
    itemShortcut: {
      flex: "none",
      color: "text.muted",
      fontSize: "small",
    },
    groupLabel: {
      paddingBlockStart: "3",
      paddingBlockEnd: "2",
      paddingInline: "4",
      fontSize: "small",
      fontWeight: "semibold",
      color: "text.muted",
      userSelect: "none",
    },
    separatorWrap: {
      paddingBlock: "2",
    },
    separator: {
      height: "[1px]",
      background: "hairline",
    },
    indicator: {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: "[14px]",
      flex: "none",
      fontSize: "small",
      "&:not([data-checked])": {
        visibility: "hidden",
      },
    },
  },
  // A variant, not a class beside the item's: the recipe merges it into the base, so the item
  // carries one color. Two atomic color classes would be decided by stylesheet order.
  variants: {
    tone: {
      default: {},
      danger: { item: { color: "red" } },
    },
  },
  defaultVariants: { tone: "default" },
});

const menuClasses = menuRecipe();
const dangerItemClass = menuRecipe({ tone: "danger" }).item;

export function MenuRoot({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ...props
}: BaseMenu.Root.Props): ReactElement {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  // Its popup portals out of the dock occupant that is covered, so the root closes it.
  const covered = useDockCovered();
  if (covered && uncontrolledOpen) setUncontrolledOpen(false);
  const isOpen = !covered && (isControlled ? controlledOpen : uncontrolledOpen);

  // Register uncontrolled menus on the shared Escape stack so opening a menu
  // inside a modal/sheet (e.g. `PrSelector`'s row `⋯` menu) peels off the menu
  // first on Escape rather than closing the parent modal underneath it.
  useDismissible(!isControlled && isOpen, () => {
    setUncontrolledOpen(false);
  });

  return (
    <BaseMenu.Root
      open={isOpen}
      onOpenChange={(nextOpen, eventDetails) => {
        if (!isControlled) setUncontrolledOpen(nextOpen);
        onOpenChange?.(nextOpen, eventDetails);
      }}
      {...props}
    />
  );
}
export const MenuTrigger = BaseMenu.Trigger;
export const MenuPortal = BaseMenu.Portal;
export const MenuPositioner = BaseMenu.Positioner;
export const MenuGroup = BaseMenu.Group;

const CHECK_MARK = <Check size={12} aria-hidden="true" />;

export const MenuSeparator = forwardRef<HTMLDivElement, BaseMenu.Separator.Props>(
  function MenuSeparator({ className, ...props }, ref) {
    const sepClassName = typeof className === "string" ? className : undefined;
    return (
      <div role="none" className={menuClasses.separatorWrap}>
        <BaseMenu.Separator
          ref={ref}
          data-menu-part="separator"
          className={cx(menuClasses.separator, sepClassName)}
          {...props}
        />
      </div>
    );
  },
);

export const MenuGroupLabel = forwardRef<HTMLDivElement, BaseMenu.GroupLabel.Props>(
  function MenuGroupLabel({ className, ...props }, ref) {
    const labelClassName = typeof className === "string" ? className : undefined;
    return (
      <BaseMenu.GroupLabel
        ref={ref}
        data-menu-part="group-label"
        className={cx(menuClasses.groupLabel, labelClassName)}
        {...props}
      />
    );
  },
);

export interface MenuPopupProps extends BaseMenu.Popup.Props {
  tone?: SurfaceTone;
  as?: ElementType;
}

export const MenuPopup = forwardRef<HTMLDivElement, MenuPopupProps>(function MenuPopup(
  { tone = "pop", as, className, children, ...props },
  ref,
) {
  return (
    <BaseMenu.Popup
      ref={ref}
      {...props}
      render={(popupProps: any) => {
        const popupClassName =
          typeof popupProps.className === "string" ? popupProps.className : undefined;
        const selfClassName = typeof className === "string" ? className : undefined;
        return (
          <Surface
            kind="menu"
            tone={tone}
            as={as}
            {...popupProps}
            className={cx(menuClasses.popup, popupClassName, selfClassName)}
          >
            {children}
          </Surface>
        );
      }}
    />
  );
});

export interface MenuItemProps extends Omit<BaseMenu.Item.Props, "label"> {
  icon?: ReactNode;
  label?: ReactNode;
  shortcut?: ReactNode;
  tone?: "default" | "danger";
}

export const MenuItem = forwardRef<HTMLElement, MenuItemProps>(function MenuItem(
  { icon, label, shortcut, tone = "default", className, children, ...props },
  ref,
) {
  const itemClassName = typeof className === "string" ? className : undefined;
  return (
    <BaseMenu.Item
      ref={ref}
      data-menu-part="item"
      data-tone={tone}
      className={cx(tone === "danger" ? dangerItemClass : menuClasses.item, itemClassName)}
      {...props}
    >
      {icon && (
        <span data-menu-part="item-icon" className={menuClasses.itemIcon}>
          {icon}
        </span>
      )}
      {label && (
        <span data-menu-part="item-label" className={menuClasses.itemLabel}>
          {label}
        </span>
      )}
      {shortcut && (
        <span data-menu-part="item-shortcut" className={menuClasses.itemShortcut}>
          {shortcut}
        </span>
      )}
      {children}
    </BaseMenu.Item>
  );
});

export const MenuRadioGroup = BaseMenu.RadioGroup;

export interface MenuRadioItemProps extends Omit<BaseMenu.RadioItem.Props, "label"> {
  icon?: ReactNode;
  label?: ReactNode;
  shortcut?: ReactNode;
  indicator?: ReactNode;
}

export const MenuRadioItem = forwardRef<HTMLElement, MenuRadioItemProps>(function MenuRadioItem(
  { icon, label, shortcut, indicator, className, children, closeOnClick = true, ...props },
  ref,
) {
  const itemClassName = typeof className === "string" ? className : undefined;
  return (
    <BaseMenu.RadioItem
      ref={ref}
      data-menu-part="radio-item"
      className={cx(menuClasses.item, itemClassName)}
      closeOnClick={closeOnClick}
      {...props}
    >
      <BaseMenu.RadioItemIndicator
        keepMounted
        data-menu-part="indicator"
        className={menuClasses.indicator}
      >
        {indicator ?? CHECK_MARK}
      </BaseMenu.RadioItemIndicator>
      {icon && (
        <span data-menu-part="item-icon" className={menuClasses.itemIcon}>
          {icon}
        </span>
      )}
      {label && (
        <span data-menu-part="item-label" className={menuClasses.itemLabel}>
          {label}
        </span>
      )}
      {shortcut && (
        <span data-menu-part="item-shortcut" className={menuClasses.itemShortcut}>
          {shortcut}
        </span>
      )}
      {children}
    </BaseMenu.RadioItem>
  );
});

export interface MenuCheckboxItemProps extends Omit<BaseMenu.CheckboxItem.Props, "label"> {
  icon?: ReactNode;
  label?: ReactNode;
  shortcut?: ReactNode;
  indicator?: ReactNode;
}

export const MenuCheckboxItem = forwardRef<HTMLElement, MenuCheckboxItemProps>(
  function MenuCheckboxItem(
    { icon, label, shortcut, indicator, className, children, closeOnClick = false, ...props },
    ref,
  ) {
    const itemClassName = typeof className === "string" ? className : undefined;
    return (
      <BaseMenu.CheckboxItem
        ref={ref}
        data-menu-part="checkbox-item"
        className={cx(menuClasses.item, itemClassName)}
        closeOnClick={closeOnClick}
        {...props}
      >
        <BaseMenu.CheckboxItemIndicator
          keepMounted
          data-menu-part="indicator"
          className={menuClasses.indicator}
        >
          {indicator ?? CHECK_MARK}
        </BaseMenu.CheckboxItemIndicator>
        {icon && (
          <span data-menu-part="item-icon" className={menuClasses.itemIcon}>
            {icon}
          </span>
        )}
        {label && (
          <span data-menu-part="item-label" className={menuClasses.itemLabel}>
            {label}
          </span>
        )}
        {shortcut && (
          <span data-menu-part="item-shortcut" className={menuClasses.itemShortcut}>
            {shortcut}
          </span>
        )}
        {children}
      </BaseMenu.CheckboxItem>
    );
  },
);

export const Menu = Object.assign(MenuRoot, {
  Root: MenuRoot,
  Trigger: MenuTrigger,
  Portal: MenuPortal,
  Positioner: MenuPositioner,
  Popup: MenuPopup,
  Item: MenuItem,
  CheckboxItem: MenuCheckboxItem,
  Separator: MenuSeparator,
  Group: MenuGroup,
  GroupLabel: MenuGroupLabel,
  RadioGroup: MenuRadioGroup,
  RadioItem: MenuRadioItem,
});
