import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cva } from "styled-system/css";

export type BadgeTone = "neutral" | "accent" | "success" | "danger" | "warning" | "done";
export type BadgeVariant = "subtle" | "outline" | "solid";
export type BadgeSize = "sm" | "md";

const badgeRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "1",
    borderRadius: "full",
    borderWidth: "1px",
    borderStyle: "solid",
    fontWeight: "medium",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
    lineHeight: "[1]",
  },
  variants: {
    tone: {
      neutral: {},
      accent: {},
      success: {},
      danger: {},
      warning: {},
      done: {},
    },
    variant: {
      subtle: {
        borderColor: "transparent",
      },
      outline: {
        background: "transparent",
      },
      solid: {
        borderColor: "transparent",
      },
    },
    size: {
      sm: {
        height: "[18px]",
        paddingBlock: "0",
        paddingInline: "3",
        fontSize: "small",
      },
      md: {
        height: "[20px]",
        paddingBlock: "0",
        paddingInline: "4",
        fontSize: "caption",
      },
    },
    mono: {
      false: {
        fontFamily: "sans",
      },
      true: {
        fontFamily: "mono",
      },
    },
  },
  compoundVariants: [
    {
      variant: "subtle",
      tone: "neutral",
      css: {
        background: "selection.quiet",
        color: "text.muted",
      },
    },
    {
      variant: "subtle",
      tone: "accent",
      css: {
        background: "[color-mix(in srgb, {colors.accent} 14%, transparent)]",
        color: "accent",
      },
    },
    {
      variant: "subtle",
      tone: "success",
      css: {
        background: "add.bg",
        color: "green",
      },
    },
    {
      variant: "subtle",
      tone: "danger",
      css: {
        background: "del.bg",
        color: "red",
      },
    },
    {
      variant: "subtle",
      tone: "warning",
      css: {
        background: "[color-mix(in srgb, {colors.yellow} 16%, transparent)]",
        color: "yellow",
      },
    },
    {
      variant: "subtle",
      tone: "done",
      css: {
        background: "[color-mix(in srgb, {colors.purple} 16%, transparent)]",
        color: "purple",
      },
    },
    {
      variant: "outline",
      tone: "neutral",
      css: {
        borderColor: "border",
        color: "text.muted",
      },
    },
    {
      variant: "outline",
      tone: "accent",
      css: {
        borderColor: "accent",
        color: "accent",
      },
    },
    {
      variant: "outline",
      tone: "success",
      css: {
        borderColor: "green",
        color: "green",
      },
    },
    {
      variant: "outline",
      tone: "danger",
      css: {
        borderColor: "red",
        color: "red",
      },
    },
    {
      variant: "outline",
      tone: "warning",
      css: {
        borderColor: "yellow",
        color: "yellow",
      },
    },
    {
      variant: "outline",
      tone: "done",
      css: {
        borderColor: "purple",
        color: "purple",
      },
    },
    {
      variant: "solid",
      tone: "neutral",
      css: {
        background: "text.muted",
        color: "bg",
      },
    },
    {
      variant: "solid",
      tone: "accent",
      css: {
        background: "accent",
        color: "accent.fg",
      },
    },
    {
      variant: "solid",
      tone: "success",
      css: {
        background: "green",
        color: "green.fg",
      },
    },
    {
      variant: "solid",
      tone: "danger",
      css: {
        background: "red",
        color: "red.fg",
      },
    },
    {
      variant: "solid",
      tone: "warning",
      css: {
        background: "yellow",
        color: "bg",
      },
    },
    {
      variant: "solid",
      tone: "done",
      css: {
        background: "purple",
        color: "accent.fg",
      },
    },
  ],
  defaultVariants: {
    tone: "neutral",
    variant: "subtle",
    size: "sm",
    mono: false,
  },
});

export interface BadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "className" | "style"> {
  tone?: BadgeTone;
  variant?: BadgeVariant;
  size?: BadgeSize;
  mono?: boolean;
  children?: ReactNode;
  ref?: Ref<HTMLSpanElement>;
}

export function Badge({
  tone = "neutral",
  variant = "subtle",
  size = "sm",
  mono = false,
  children,
  ...rest
}: BadgeProps) {
  return (
    <span
      data-badge=""
      data-tone={tone}
      data-variant={variant}
      data-size={size}
      className={badgeRecipe({ tone, variant, size, mono })}
      {...rest}
    >
      {children}
    </span>
  );
}
