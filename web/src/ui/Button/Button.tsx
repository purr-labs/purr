import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx } from "../../lib/cx.ts";

export type ButtonVariant = "default" | "primary" | "verdict" | "ghost" | "quiet" | "danger";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: boolean;
  pressed?: boolean;
  children?: ReactNode;
  /** React 19 passes ref as a prop; `...rest` hands it to the <button>. */
  ref?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = "default",
  size,
  icon = false,
  pressed,
  type = "button",
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      className={cx(
        "btn",
        variant !== "default" && `btn-${variant}`,
        size === "sm" && "btn-sm",
        icon && "btn-icon-btn",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, "icon"> {
  "aria-label": string;
  icon: ReactNode;
  tooltip?: ReactNode;
}

export function IconButton({
  "aria-label": ariaLabel,
  icon,
  tooltip: _tooltip,
  className,
  ...rest
}: IconButtonProps) {
  return (
    <Button aria-label={ariaLabel} icon className={className} {...rest}>
      <span className="btn-icon">{icon}</span>
    </Button>
  );
}
