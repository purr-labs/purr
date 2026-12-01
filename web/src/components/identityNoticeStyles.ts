// The identity notices' shared chrome: the banner under the toolbar
// (`IdentityConfirmBanner`, `TabIdentityNotice`) and the question sheets
// (`IdentityConfirmDialog`, `IdentityWriteQuestion`). Plain class strings, so
// each surface composes the same anatomy without a cross-file recipe
// (AGENTS.md §2.8).
import { css } from "styled-system/css";

export const identityBannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
  paddingBlock: "4",
  paddingInline: "4.5",
  background: "[color-mix(in srgb, {colors.accent} 9%, {colors.bg.sunken})]",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "caption",
  lineHeight: "[1.4]",
  color: "text",
  flex: "none",
});

export const identityBannerActionsClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "flex-end",
  flexWrap: "wrap",
  gap: "2",
  flex: "none",
});

export const identitySheetClass = css({
  "&[data-surface='sheet']": {
    paddingInline: "0",
  },
});

export const identitySheetHeadClass = css({
  "[data-surface='sheet'] > &": {
    paddingInline: "6",
  },
});

export const identitySheetTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
});

export const identityLabelLoginClass = css({
  display: "inline-block",
  maxWidth: "[16ch]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
});
