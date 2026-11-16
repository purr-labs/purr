import type { ButtonHTMLAttributes, HTMLAttributes, LiHTMLAttributes, ReactNode, Ref } from "react";
import { cva, type RecipeVariantProps } from "styled-system/css";

export const listRowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    gap: "2",
    width: "full",
    textAlign: "left",
    transition: "[none]",
    boxSizing: "border-box",
    border: "none",
    background: "transparent",
    color: "text",
    font: "[inherit]",
    borderRadius: "sm",
    paddingBlock: "2",
    paddingInline: "4",
    cursor: "pointer",
    userSelect: "none",
    outline: "[none]",
  },
  variants: {
    hoverTone: {
      selection: {
        "&:hover:not(:disabled):not([aria-disabled='true']), &:focus-visible:not(:disabled):not([aria-disabled='true']), &[data-highlighted]":
          {
            background: "selection.quiet",
          },
      },
      control: {
        "&:hover:not(:disabled):not([aria-disabled='true']), &:focus-visible:not(:disabled):not([aria-disabled='true']), &[data-highlighted]":
          {
            background: "control.hover",
          },
      },
      sunken: {
        "&:hover:not(:disabled):not([aria-disabled='true']), &:focus-visible:not(:disabled):not([aria-disabled='true']), &[data-highlighted]":
          {
            background: "bg.sunken",
          },
      },
    },
    active: {
      true: {},
      false: {},
    },
    compact: {
      true: {
        paddingBlock: "1",
        paddingInline: "3",
        fontSize: "caption",
      },
      false: {},
    },
    disabled: {
      true: {
        opacity: "[0.55]",
        cursor: "default",
      },
      false: {},
    },
  },
  compoundVariants: [
    {
      active: true,
      hoverTone: "selection",
      css: {
        background: "selection.quiet",
      },
    },
    {
      active: true,
      hoverTone: "control",
      css: {
        background: "control.hover",
      },
    },
    {
      active: true,
      hoverTone: "sunken",
      css: {
        background: "bg.sunken",
      },
    },
  ],
  defaultVariants: {
    hoverTone: "selection",
    active: false,
    compact: false,
    disabled: false,
  },
});

export type ListRowAs = "div" | "button" | "li";
export type ListRowHoverTone = NonNullable<RecipeVariantProps<typeof listRowRecipe>["hoverTone"]>;

interface ListRowBaseProps {
  active?: boolean;
  hoverTone?: ListRowHoverTone;
  compact?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}

export type ListRowProps =
  | (ListRowBaseProps & {
      as?: "button";
      ref?: Ref<HTMLButtonElement>;
    } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "style" | "disabled">)
  | (ListRowBaseProps & {
      as: "div";
      ref?: Ref<HTMLDivElement>;
    } & Omit<HTMLAttributes<HTMLDivElement>, "className" | "style">)
  | (ListRowBaseProps & {
      as: "li";
      ref?: Ref<HTMLLIElement>;
    } & Omit<LiHTMLAttributes<HTMLLIElement>, "className" | "style">);

export function ListRow(props: ListRowProps) {
  const {
    active = false,
    hoverTone = "selection",
    compact = false,
    disabled = false,
    children,
  } = props;

  const className = listRowRecipe({ active, hoverTone, compact, disabled });
  const dataProps = {
    "data-active": active ? "" : undefined,
    "data-hover-tone": hoverTone,
    "data-compact": compact ? "" : undefined,
    "data-disabled": disabled ? "" : undefined,
  };

  if (props.as === "div") {
    const {
      as: _as,
      active: _active,
      hoverTone: _hoverTone,
      compact: _compact,
      disabled: _disabled,
      children: _children,
      ref,
      ...rest
    } = props;
    return (
      <div
        ref={ref}
        aria-disabled={disabled || undefined}
        {...dataProps}
        {...rest}
        className={className}
      >
        {children}
      </div>
    );
  }

  if (props.as === "li") {
    const {
      as: _as,
      active: _active,
      hoverTone: _hoverTone,
      compact: _compact,
      disabled: _disabled,
      children: _children,
      ref,
      ...rest
    } = props;
    return (
      <li
        ref={ref}
        aria-disabled={disabled || undefined}
        {...dataProps}
        {...rest}
        className={className}
      >
        {children}
      </li>
    );
  }

  const {
    as: _as,
    active: _active,
    hoverTone: _hoverTone,
    compact: _compact,
    disabled: _disabled,
    children: _children,
    type = "button",
    ref,
    ...rest
  } = props;

  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled}
      {...dataProps}
      {...rest}
      className={className}
    >
      {children}
    </button>
  );
}
