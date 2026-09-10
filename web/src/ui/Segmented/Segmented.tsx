import type { ReactNode } from "react";
import { cx } from "../../lib/cx.ts";
import styles from "./Segmented.module.css";

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  tooltip?: string;
  disabled?: boolean;
}

export interface SegmentedProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  options: ReadonlyArray<SegmentedOption<T>>;
  size?: "default" | "mini";
  className?: string;
  "aria-label"?: string;
  itemRole?: "button" | "radio";
}

export function Segmented<T extends string = string>({
  value,
  onValueChange,
  options,
  size = "default",
  className,
  "aria-label": ariaLabel,
  itemRole = "radio",
}: SegmentedProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cx(styles["segmented"], size === "mini" && styles["mini"], className)}
    >
      {options.map((opt) => {
        const isSelected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            {...(itemRole === "radio" ? { role: "radio", "aria-checked": isSelected } : {})}
            aria-pressed={isSelected}
            disabled={opt.disabled}
            title={opt.tooltip}
            onClick={() => onValueChange(opt.value)}
            className={styles["item"]}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
