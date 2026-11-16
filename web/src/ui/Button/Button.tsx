import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { css } from "styled-system/css";
import { button, type ButtonVariantProps } from "styled-system/recipes";

export type ButtonVariant = NonNullable<ButtonVariantProps["variant"]>;
export type ButtonSize = NonNullable<ButtonVariantProps["size"]>;
export type ButtonShape = NonNullable<ButtonVariantProps["shape"]>;

export interface ButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "className" | "style"
> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  shape?: ButtonShape;
  icon?: boolean;
  pressed?: boolean;
  children?: ReactNode;
  /** React 19 passes ref as a prop; `...rest` hands it to the <button>. */
  ref?: Ref<HTMLButtonElement>;
}

const iconSlotClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

export function Button({
  variant = "default",
  size = "md",
  shape = "default",
  icon = false,
  pressed,
  type = "button",
  children,
  ...rest
}: ButtonProps) {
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

export interface IconButtonProps extends Omit<ButtonProps, "icon" | "children"> {
  "aria-label": string;
  icon: ReactNode;
  tooltip?: ReactNode;
}

export function IconButton({
  "aria-label": ariaLabel,
  icon,
  tooltip: _tooltip,
  ...rest
}: IconButtonProps) {
  return (
    <Button aria-label={ariaLabel} icon {...rest}>
      <span data-button-icon="" className={iconSlotClass}>
        {icon}
      </span>
    </Button>
  );
}
