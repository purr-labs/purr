import type { InputHTMLAttributes, Ref } from "react";
import { cva, type RecipeVariantProps } from "styled-system/css";
import { NO_AUTOCORRECT } from "../../lib/noAutocorrect.ts";

export const textInputRecipe = cva({
  base: {
    boxSizing: "border-box",
    minWidth: "[0]",
    font: "[inherit]",
    background: "bg",
    color: "text",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "control",
    "&:focus": {
      borderColor: "accent",
      outline: "[none]",
    },
    // Twice as thick, so not by colour alone; focused, the outer edge stays the accent.
    "&[aria-invalid='true']": {
      boxShadow: "[inset 0 0 0 1px {colors.red}]",
    },
    "&[aria-invalid='true']:not(:focus)": {
      borderColor: "red",
    },
    "&:disabled": {
      opacity: "[0.5]",
      cursor: "default",
    },
  },
  variants: {
    size: {
      sm: {
        height: "controlSm",
        paddingBlock: "1",
        paddingInline: "3",
        fontSize: "caption",
        borderRadius: "sm",
      },
      md: {
        paddingBlock: "3",
        paddingInline: "4",
        fontSize: "body",
      },
    },
    mono: {
      true: {
        fontFamily: "mono",
      },
      false: {},
    },
    fullWidth: {
      true: {
        width: "full",
      },
      false: {},
    },
  },
  defaultVariants: {
    size: "md",
    mono: false,
    fullWidth: false,
  },
});

export type TextInputSize = NonNullable<RecipeVariantProps<typeof textInputRecipe>["size"]>;

export interface TextInputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "className" | "style" | "size"
> {
  size?: TextInputSize;
  mono?: boolean;
  fullWidth?: boolean;
  noAutocorrect?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function TextInput({
  size = "md",
  mono = false,
  fullWidth = false,
  noAutocorrect = false,
  type = "text",
  ...rest
}: TextInputProps) {
  return (
    <input
      type={type}
      data-size={size}
      data-mono={mono ? "" : undefined}
      data-full-width={fullWidth ? "" : undefined}
      {...(noAutocorrect ? NO_AUTOCORRECT : undefined)}
      {...rest}
      className={textInputRecipe({ size, mono, fullWidth })}
    />
  );
}
