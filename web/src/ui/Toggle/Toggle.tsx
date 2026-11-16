import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cva } from "styled-system/css";
import type { ButtonVariant } from "../Button/Button.tsx";

const toggleRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    whiteSpace: "nowrap",
    font: "[inherit]",
    paddingBlock: "2.5",
    paddingInline: "5",
    borderRadius: "control",
    borderWidth: "1px",
    borderStyle: "solid",
    cursor: "pointer",
    "&:disabled": {
      opacity: "[0.55]",
      cursor: "default",
    },
  },
  variants: {
    variant: {
      default: {
        borderColor: "border",
        background: "bg.sunken",
        color: "text",
        "&:hover": {
          borderColor: "text.muted",
        },
        "&:disabled:hover": {
          borderColor: "border",
        },
      },
      primary: {
        background: "primary",
        borderColor: "transparent",
        color: "primary.fg",
        fontWeight: "semibold",
        boxShadow: "tbPrimary",
        "&:hover:not(:disabled)": {
          background: "primary.hover",
          borderColor: "transparent",
        },
        "&:disabled:hover": {
          borderColor: "transparent",
        },
      },
      verdict: {
        background: "green",
        borderColor: "transparent",
        color: "green.fg",
        fontWeight: "semibold",
        boxShadow: "tbPrimary",
        "&:hover:not(:disabled)": {
          background: "verdict.hover",
          borderColor: "transparent",
        },
        "&:disabled:hover": {
          borderColor: "transparent",
        },
      },
      ghost: {
        background: "transparent",
        borderColor: "transparent",
        color: "text.muted",
        "&:hover": {
          background: "control.bg",
          color: "text",
          borderColor: "transparent",
        },
        "&:disabled:hover": {
          borderColor: "transparent",
        },
      },
      quiet: {
        background: "transparent",
        borderColor: "transparent",
        color: "text.muted",
        "&:disabled:hover": {
          borderColor: "transparent",
        },
      },
      danger: {
        background: "transparent",
        borderColor: "red",
        color: "red",
        fontWeight: "semibold",
        "&:hover, &:focus-visible": {
          background: "red",
          borderColor: "red",
          color: "red.fg",
        },
        "&:disabled, &:disabled:hover": {
          background: "transparent",
          borderColor: "red",
          color: "red",
          opacity: "[0.55]",
          cursor: "default",
        },
      },
    },
    tone: {
      solid: {
        '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
          background: "control.bg",
          borderColor: "hairline",
          color: "text",
          fontWeight: "medium",
        },
      },
      tint: {
        '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
          background: "[color-mix(in srgb, {colors.accent} 14%, transparent)]",
          color: "accent",
          borderColor: "transparent",
          fontWeight: "medium",
        },
      },
    },
  },
  defaultVariants: {
    variant: "default",
    tone: "solid",
  },
});

export interface ToggleProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onChange" | "className" | "style"
> {
  pressed: boolean;
  onPressedChange?: (pressed: boolean) => void;
  tone?: "solid" | "tint";
  variant?: ButtonVariant;
  children?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Toggle({
  pressed,
  onPressedChange,
  tone = "solid",
  variant = "default",
  type = "button",
  onClick,
  children,
  ...rest
}: ToggleProps) {
  return (
    <button
      type={type}
      aria-pressed={pressed}
      data-tone={tone}
      data-variant={variant}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) {
          onPressedChange?.(!pressed);
        }
      }}
      className={toggleRecipe({ variant, tone })}
      {...rest}
    >
      {children}
    </button>
  );
}
