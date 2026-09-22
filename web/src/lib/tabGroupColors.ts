import type { TabGroupColor } from "./tabGroups.ts";

export const TAB_GROUP_COLOR_CONFIG: Record<
  TabGroupColor,
  { label: string; dot: string; bg: string; border: string; text: string }
> = {
  blue: {
    label: "Blue",
    dot: "#0969da",
    bg: "rgba(9, 105, 218, 0.15)",
    border: "rgba(9, 105, 218, 0.35)",
    text: "var(--accent, #0969da)",
  },
  purple: {
    label: "Purple",
    dot: "#8250df",
    bg: "rgba(130, 80, 223, 0.15)",
    border: "rgba(130, 80, 223, 0.35)",
    text: "#8250df",
  },
  teal: {
    label: "Teal",
    dot: "#1ba096",
    bg: "rgba(27, 160, 150, 0.15)",
    border: "rgba(27, 160, 150, 0.35)",
    text: "#1ba096",
  },
  green: {
    label: "Green",
    dot: "#1a7f37",
    bg: "rgba(26, 127, 55, 0.15)",
    border: "rgba(26, 127, 55, 0.35)",
    text: "var(--green, #1a7f37)",
  },
  amber: {
    label: "Amber",
    dot: "#d97706",
    bg: "rgba(217, 119, 6, 0.15)",
    border: "rgba(217, 119, 6, 0.35)",
    text: "#d97706",
  },
  coral: {
    label: "Coral",
    dot: "#eb5757",
    bg: "rgba(235, 87, 87, 0.15)",
    border: "rgba(235, 87, 87, 0.35)",
    text: "#eb5757",
  },
  gray: {
    label: "Gray",
    dot: "#64748b",
    bg: "rgba(100, 116, 139, 0.15)",
    border: "rgba(100, 116, 139, 0.35)",
    text: "#64748b",
  },
  pink: {
    label: "Pink",
    dot: "#ec4899",
    bg: "rgba(236, 72, 153, 0.15)",
    border: "rgba(236, 72, 153, 0.35)",
    text: "#ec4899",
  },
};
