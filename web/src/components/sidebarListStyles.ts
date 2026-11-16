import { css } from "styled-system/css";
import type { SystemStyleObject } from "styled-system/types";

export const sbGroupClass = css({
  fontSize: "small",
  fontWeight: "semibold",
  color: "text.muted",
  paddingTop: "4.5",
  paddingInline: "4",
  paddingBottom: "2",
  display: "flex",
  alignItems: "center",
  gap: "2",
  userSelect: "none",
  "&:first-child": {
    paddingTop: "3",
  },
});

export const sbGroupMetaClass = css({
  color: "text.muted",
  fontWeight: "normal",
});

export const sbDirLabelClass = css({
  paddingTop: "3",
  paddingInline: "4",
  paddingBottom: "1",
  color: "text.muted",
  fontSize: "small",
  fontFamily: "mono",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

/**
 * Shared base style object for sidebar source-list rows (`FilePane` and `CommitRail`).
 * Each consumer defines its own local `cva()` recipe (`fileRowRecipe` / `commitRowRecipe`)
 * rather than importing a `cva()` across module boundaries (`styleDiscipline.test.ts`).
 */
export const sbRowBaseStyles: SystemStyleObject = {
  display: "grid",
  gridTemplateColumns: "[auto 1fr auto]",
  alignItems: "center",
  gap: "3",
  height: "[26px]",
  paddingBlock: "0",
  paddingInline: "4",
  borderRadius: "sm",
  color: "text",
  cursor: "pointer",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "transparent",
  userSelect: "none",
  boxSizing: "border-box",
  transition: "[none]",
  "&:hover": {
    background: "selection.quiet",
  },
};

export const sbLeadClass = css({
  width: "[16px]",
  display: "grid",
  placeItems: "center",
  color: "[color-mix(in srgb, {colors.accent} 85%, {colors.text})]",
  "& svg": {
    flex: "none",
  },
});

export const sbNameClass = css({
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

export const sbSubClass = css({
  gridColumn: "[2 / span 2]",
  fontSize: "small",
  color: "text.muted",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  // Tightens secondary line spacing under primary title in two-line sidebar rows
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token
  marginTop: "[-3px]",
});

export const sbMetaClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
});
