import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import type { ButtonVariant } from "../Button/Button.tsx";
import styles from "./Toggle.module.css";

export interface ToggleProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  pressed: boolean;
  onPressedChange?: (pressed: boolean) => void;
  tone?: "solid" | "tint";
  variant?: ButtonVariant;
  children?: ReactNode;
}

export function Toggle({
  pressed,
  onPressedChange,
  tone = "solid",
  variant = "default",
  type = "button",
  onClick,
  className,
  children,
  ...rest
}: ToggleProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          onPressedChange?.(!pressed);
        }
      }}
      className={cx(
        styles["btn-toggle"],
        variant !== "default" && styles[`btn-${variant}`],
        tone === "tint" && styles["tone-tint"],
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}
