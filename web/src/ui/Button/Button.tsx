import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import styles from "./Button.module.css";

export type ButtonVariant = "default" | "primary" | "ghost" | "quiet";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  icon?: boolean;
  pressed?: boolean;
  children?: ReactNode;
}

export function Button({
  variant = "default",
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
        styles["btn"],
        variant !== "default" && styles[`btn-${variant}`],
        icon && styles["btn-icon-btn"],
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
      <span className={styles["btn-icon"]}>{icon}</span>
    </Button>
  );
}
