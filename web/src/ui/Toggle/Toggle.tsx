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
    size: {
      md: {
        paddingBlock: "2.5",
        paddingInline: "5",
      },
      // The dense rows' height (the dashboard's involvement group and refine toggles).
      sm: {
        height: "controlSm",
        paddingBlock: "0",
        paddingInline: "4",
        fontSize: "caption",
        lineHeight: "[22px]",
        borderRadius: "sm",
      },
      // An icon alone, inside a text input (search's match case, whole word and regex).
      icon: {
        width: "[22px]",
        height: "[20px]",
        padding: "0",
        borderRadius: "sm",
      },
    },
    // Joins a toggle to the control beside it (a toggle and its action): the side that touches
    // loses its radius, and the right half drops the shared border.
    attached: {
      none: {},
      left: {
        borderTopRightRadius: "none",
        borderBottomRightRadius: "none",
      },
      right: {
        borderTopLeftRadius: "none",
        borderBottomLeftRadius: "none",
        borderLeftWidth: "0",
        paddingInlineStart: "2",
        paddingInlineEnd: "3",
      },
    },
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
  compoundVariants: [
    // A ghost half joined to an action keeps its hairline: the action drops the shared side,
    // so without it the pair would read as a box open on the left.
    {
      variant: "ghost",
      attached: "left",
      css: {
        borderColor: "border",
        "&:hover": { borderColor: "border" },
        "&:disabled:hover": { borderColor: "border" },
      },
    },
  ],
  defaultVariants: {
    size: "md",
    attached: "none",
    variant: "default",
    tone: "solid",
  },
});

export interface ToggleProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "onChange" | "className" | "style"
> {
  /**
   * Omitted, the control is no toggle but an action joined to one (`attached="right"`: Load, Try
   * again, Settings beside a source toggle): it carries no `aria-pressed` and never changes look.
   */
  pressed?: boolean;
  onPressedChange?: (pressed: boolean) => void;
  tone?: "solid" | "tint";
  variant?: ButtonVariant;
  size?: "md" | "sm" | "icon";
  attached?: "none" | "left" | "right";
  children?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export function Toggle({
  pressed,
  onPressedChange,
  tone = "solid",
  variant = "default",
  size = "md",
  attached = "none",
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
          if (pressed !== undefined) onPressedChange?.(!pressed);
        }
      }}
      className={toggleRecipe({ variant, tone, size, attached })}
      {...rest}
    >
      {children}
    </button>
  );
}
