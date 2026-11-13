import type { TabGroupColor } from "./tabGroups.ts";

const groupColorEntry = (label: string, token: string) => ({
  label,
  dot: `var(${token})`,
  bg: `color-mix(in srgb, var(${token}) 15%, transparent)`,
  border: `color-mix(in srgb, var(${token}) 35%, transparent)`,
  text: `var(${token})`,
});

export const TAB_GROUP_COLOR_CONFIG: Record<
  TabGroupColor,
  { label: string; dot: string; bg: string; border: string; text: string }
> = {
  blue: groupColorEntry("Blue", "--tab-group-blue"),
  purple: groupColorEntry("Purple", "--tab-group-purple"),
  teal: groupColorEntry("Teal", "--tab-group-teal"),
  green: groupColorEntry("Green", "--tab-group-green"),
  amber: groupColorEntry("Amber", "--tab-group-amber"),
  coral: groupColorEntry("Coral", "--tab-group-coral"),
  gray: groupColorEntry("Gray", "--tab-group-gray"),
  pink: groupColorEntry("Pink", "--tab-group-pink"),
};
