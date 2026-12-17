import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { css } from "styled-system/css";
import { button, type ButtonVariantProps } from "styled-system/recipes";

export type ButtonVariant = NonNullable<ButtonVariantProps["variant"]>;
/**
 * Every size the recipe has. `xs` is the fixed 22px icon square (no padding, so text in it
 * overflows): only `IconButton` takes it, with its required icon and `aria-label`.
 */
export type IconButtonSize = NonNullable<ButtonVariantProps["size"]>;
/** The sizes a button with text takes: `xs` is not one (see `IconButtonSize`). */
export type ButtonSize = Exclude<IconButtonSize, "xs">;
export type ButtonShape = NonNullable<ButtonVariantProps["shape"]>;

interface ButtonBaseProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "className" | "style"
> {
  variant?: ButtonVariant;
  shape?: ButtonShape;
  icon?: boolean;
  pressed?: boolean;
  children?: ReactNode;
  /** React 19 passes ref as a prop; `...rest` hands it to the <button>. */
  ref?: Ref<HTMLButtonElement>;
}

export interface ButtonProps extends ButtonBaseProps {
  /**
   * A text size. The type has no `xs`, so a `<Button size="xs">` is a type error wherever it is
   * written: directly, or as a menu or popover trigger's `render` element. An icon-only `xs`
   * control is an `IconButton`.
   */
  size?: ButtonSize;
}

const iconSlotClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

/** The one renderer behind `Button` and `IconButton`; it takes every size, so it stays private. */
function ButtonBase({
  variant = "default",
  size = "md",
  shape = "default",
  icon = false,
  pressed,
  type = "button",
  children,
  ...rest
}: ButtonBaseProps & { size?: IconButtonSize }) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      data-variant={variant}
      data-size={size}
      className={button({ variant, size, shape, icon })}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Button(props: ButtonProps) {
  return <ButtonBase {...props} />;
}

export interface IconButtonProps extends Omit<ButtonBaseProps, "icon" | "children"> {
  /** Any size, `xs` included: the icon is the content and `aria-label` names it. */
  size?: IconButtonSize;
  "aria-label": string;
  icon: ReactNode;
  /** None: the icon is the content. */
  children?: never;
  tooltip?: ReactNode;
}

export function IconButton({
  "aria-label": ariaLabel,
  icon,
  tooltip: _tooltip,
  // Dropped: the icon is the content. The type takes no children, but a menu trigger's `render`
  // hands the trigger's own children to its element at runtime.
  children: _children,
  ...rest
}: IconButtonProps) {
  return (
    <ButtonBase aria-label={ariaLabel} icon {...rest}>
      <span data-button-icon="" className={iconSlotClass}>
        {icon}
      </span>
    </ButtonBase>
  );
}
