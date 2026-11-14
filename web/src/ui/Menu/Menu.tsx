import { forwardRef, useState, type ElementType, type ReactElement, type ReactNode } from "react";
import { Menu as BaseMenu } from "@base-ui/react";
import { Check } from "lucide-react";
import { cx } from "../../lib/cx.ts";
import { useDismissible } from "../../lib/dismissStack.ts";
import { Surface, type SurfaceTone } from "../Surface/Surface.tsx";
import styles from "./Menu.module.css";

export function MenuRoot({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ...props
}: BaseMenu.Root.Props): ReactElement {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const isOpen = isControlled ? controlledOpen : uncontrolledOpen;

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
      <BaseMenu.Separator
        ref={ref}
        className={cx(styles["menu-separator"], sepClassName)}
        {...props}
      />
    );
  },
);

export const MenuGroupLabel = forwardRef<HTMLDivElement, BaseMenu.GroupLabel.Props>(
  function MenuGroupLabel({ className, ...props }, ref) {
    const labelClassName = typeof className === "string" ? className : undefined;
    return (
      <BaseMenu.GroupLabel
        ref={ref}
        className={cx(styles["menu-group-label"], labelClassName)}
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
            className={cx(styles["menu-popup"], popupClassName, selfClassName)}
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
}

export const MenuItem = forwardRef<HTMLElement, MenuItemProps>(function MenuItem(
  { icon, label, shortcut, className, children, ...props },
  ref,
) {
  const itemClassName = typeof className === "string" ? className : undefined;
  return (
    <BaseMenu.Item ref={ref} className={cx(styles["menu-item"], itemClassName)} {...props}>
      {icon && <span className={styles["menu-item-icon"]}>{icon}</span>}
      {label && <span className={styles["menu-item-label"]}>{label}</span>}
      {shortcut && <span className={styles["menu-item-shortcut"]}>{shortcut}</span>}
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
      className={cx(styles["menu-item"], styles["menu-radio-item"], itemClassName)}
      closeOnClick={closeOnClick}
      {...props}
    >
      <BaseMenu.RadioItemIndicator keepMounted className={styles["menu-radio-indicator"]}>
        {indicator ?? CHECK_MARK}
      </BaseMenu.RadioItemIndicator>
      {icon && <span className={styles["menu-item-icon"]}>{icon}</span>}
      {label && <span className={styles["menu-item-label"]}>{label}</span>}
      {shortcut && <span className={styles["menu-item-shortcut"]}>{shortcut}</span>}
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
        className={cx(styles["menu-item"], styles["menu-radio-item"], itemClassName)}
        closeOnClick={closeOnClick}
        {...props}
      >
        <BaseMenu.CheckboxItemIndicator keepMounted className={styles["menu-radio-indicator"]}>
          {indicator ?? CHECK_MARK}
        </BaseMenu.CheckboxItemIndicator>
        {icon && <span className={styles["menu-item-icon"]}>{icon}</span>}
        {label && <span className={styles["menu-item-label"]}>{label}</span>}
        {shortcut && <span className={styles["menu-item-shortcut"]}>{shortcut}</span>}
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
