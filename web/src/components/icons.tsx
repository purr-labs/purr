import type { ReactNode } from "react";
import { css } from "styled-system/css";
import {
  Code,
  Columns,
  File,
  FileText,
  Folder,
  FoldVertical,
  GitCommit,
  GitPullRequest,
  History,
  Inbox,
  MessagesSquare,
  MoreHorizontal,
  PanelLeft,
  RefreshCw,
  Rows,
  Search,
  Settings,
  Sliders,
  Tag,
  UnfoldVertical,
} from "lucide-react";

const btnIconClass = css({
  flex: "none",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
});

/**
 * Lucide icon wrappers for purr's standard actions and indicators.
 * Spec §3.6: lucide-react wrapped in <LucideProvider strokeWidth={1.5} absoluteStrokeWidth>.
 * icons.tsx keeps its exported names as thin Lucide wrappers so existing call sites
 * and tests do not change; new icons import from Lucide directly.
 */

export const InboxIcon = (): ReactNode => (
  <Inbox size={16} className={btnIconClass} aria-hidden="true" />
);

export const TagIcon = (): ReactNode => (
  <Tag size={16} className={btnIconClass} aria-hidden="true" />
);

export const NoteIcon = (): ReactNode => (
  <FileText size={16} className={btnIconClass} aria-hidden="true" />
);

export const SearchIcon = (): ReactNode => (
  <Search size={16} className={btnIconClass} aria-hidden="true" />
);

export const SyncIcon = (): ReactNode => (
  <RefreshCw size={16} className={btnIconClass} aria-hidden="true" />
);

export const HistoryIcon = (): ReactNode => (
  <History size={16} className={btnIconClass} aria-hidden="true" />
);

export const GearIcon = (): ReactNode => (
  <Settings size={16} className={btnIconClass} aria-hidden="true" />
);

export const CommentDiscussionIcon = (): ReactNode => (
  <MessagesSquare size={16} className={btnIconClass} aria-hidden="true" />
);

export const FileIcon = (): ReactNode => (
  <File size={16} className={btnIconClass} aria-hidden="true" />
);

export const SizeIcon = (): ReactNode => (
  <Sliders size={16} className={btnIconClass} aria-hidden="true" />
);

export const CodeIcon = (): ReactNode => (
  <Code size={16} className={btnIconClass} aria-hidden="true" />
);

export const SidebarIcon = (): ReactNode => (
  <PanelLeft size={16} className={btnIconClass} aria-hidden="true" />
);

export const BrowseIcon = (): ReactNode => (
  <GitPullRequest size={16} className={btnIconClass} aria-hidden="true" />
);

export const UnifiedViewIcon = (): ReactNode => (
  <Rows size={16} className={btnIconClass} aria-hidden="true" />
);

export const SplitViewIcon = (): ReactNode => (
  <Columns size={16} className={btnIconClass} aria-hidden="true" />
);

export const MoreIcon = (): ReactNode => (
  <MoreHorizontal size={16} className={btnIconClass} aria-hidden="true" />
);

export const CommitIcon = (): ReactNode => (
  <GitCommit size={16} className={btnIconClass} aria-hidden="true" />
);

export const FolderIcon = (): ReactNode => (
  <Folder size={16} className={btnIconClass} aria-hidden="true" />
);

export const UnfoldIcon = (): ReactNode => (
  <UnfoldVertical size={14} className={btnIconClass} aria-hidden="true" />
);

export const FoldIcon = (): ReactNode => (
  <FoldVertical size={14} className={btnIconClass} aria-hidden="true" />
);
