import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cva } from "styled-system/css";

const emptyStateRecipe = cva({
  base: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    gap: "2",
    color: "text.muted",
    fontSize: "caption",
    // A server message can carry a full oid or a long path; it wraps in a narrow pane. It
    // inherits, so a message a caller wraps in its own <span> wraps too. Buttons keep their words
    // whole regardless: the button recipe is `whiteSpace: nowrap`.
    overflowWrap: "anywhere",
  },
  variants: {
    compact: {
      false: {
        height: "full",
        paddingBlock: "6",
        paddingInline: "6",
      },
      true: {
        height: "auto",
        paddingBlock: "4",
        paddingInline: "4",
      },
    },
  },
  defaultVariants: {
    compact: false,
  },
});

export interface EmptyStateProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "className" | "style"
> {
  compact?: boolean;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

export function EmptyState({ compact = false, children, ...rest }: EmptyStateProps) {
  return (
    <div
      data-empty-state=""
      data-compact={compact ? "true" : undefined}
      className={emptyStateRecipe({ compact })}
      {...rest}
    >
      {children}
    </div>
  );
}
