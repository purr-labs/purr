import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { css } from "styled-system/css";
import { Chip, type ChipSize, type ChipTone } from "./Chip.tsx";

/**
 * The button has no chrome of its own: the interactive `<Chip>` inside is the pill, with its
 * own hover and open states. `flex`, not `inline-flex`: a disabled trigger sits in the
 * tooltip's inline-block wrapper, where an inline box would add a baseline gap and move the
 * chip by a pixel.
 */
const chipButtonClass = css({
  display: "flex",
  alignItems: "center",
  flex: "none",
  minWidth: "[0]",
  paddingBlock: "0",
  paddingInline: "0",
  border: "none",
  borderRadius: "full",
  background: "transparent",
  color: "inherit",
  font: "[inherit]",
  cursor: "pointer",
  "&:focus-visible": {
    outline: "[2px solid {colors.accent}]",
    outlineOffset: "px",
  },
  "&:disabled": {
    cursor: "default",
    opacity: "0.55",
  },
});

export interface ChipButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "className" | "style"
> {
  tone?: ChipTone;
  size?: ChipSize;
  mono?: boolean;
  /** Let the pill shrink below its content, for a text child that truncates. */
  truncate?: boolean;
  children?: ReactNode;
  /** React 19 passes ref as a prop; `...rest` hands it to the <button>. */
  ref?: Ref<HTMLButtonElement>;
}

/**
 * A chip that is a control: a `<button>` with no chrome around an interactive `<Chip>`. It
 * forwards its ref and props, so it is also a `MenuTrigger` / `PopoverTrigger` `render` target.
 */
export function ChipButton({
  tone,
  size,
  mono,
  truncate,
  type = "button",
  children,
  ...rest
}: ChipButtonProps) {
  return (
    <button type={type} data-chip-button="" {...rest} className={chipButtonClass}>
      <Chip interactive tone={tone} size={size} mono={mono} truncate={truncate}>
        {children}
      </Chip>
    </button>
  );
}
