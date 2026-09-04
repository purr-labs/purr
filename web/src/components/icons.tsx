import type { ReactNode } from "react";

// Small inline SVGs for the header's icon buttons — same convention as
// `OfflineIndicator.tsx`'s `CloudOffIcon` (a 16x16 viewBox, stroked in
// `currentColor`, no icon-library dependency): every one of these is
// `aria-hidden`, because the button that wraps it always carries its own
// `aria-label` — the icon is decoration, the label is the accessible name.
// Shapes follow the industry-standard glyph for each action (Octicons'
// inbox/tag/search/sync/history are the closest ecosystem precedent) rather
// than inventing new ones, so a returning GitHub user recognizes them on
// sight.

const ICON_PROPS = {
  viewBox: "0 0 16 16",
  width: 15,
  height: 15,
  "aria-hidden": true,
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

/** The review inbox: a tray with a notch, the standard "inbox" glyph. */
export const InboxIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <path d="M2 9.25V4.5C2 3.67 2.67 3 3.5 3H12.5C13.33 3 14 3.67 14 4.5V9.25" />
    <path d="M2 9.25H5.4L6.4 10.75H9.6L10.6 9.25H14" />
    <path d="M2 9.25V12C2 12.55 2.45 13 3 13H13C13.55 13 14 12.55 14 12V9.25" />
  </svg>
);

/** Labels: a price tag with its punched hole, the standard "tag" glyph. */
export const TagIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <path d="M2 7.4V3.5C2 2.67 2.67 2 3.5 2H7.4C7.8 2 8.18 2.16 8.46 2.44L13.56 7.54C14.15 8.13 14.15 9.07 13.56 9.66L9.66 13.56C9.07 14.15 8.13 14.15 7.54 13.56L2.44 8.46C2.16 8.18 2 7.8 2 7.4Z" />
    <circle cx="5.1" cy="5.1" r="1" fill="currentColor" stroke="none" />
  </svg>
);

/** Search: a magnifying glass, the standard "search" glyph. */
export const SearchIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <circle cx="6.8" cy="6.8" r="4.3" />
    <path d="M10.1 10.1L14 14" />
  </svg>
);

/** Refresh: two opposing curved arrows, the standard "sync" glyph. */
export const SyncIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <path d="M13.5 8A5.5 5.5 0 0 1 3.7 10.9" />
    <path d="M3.7 10.9L2.6 13.4 5.3 12.6" />
    <path d="M2.5 8A5.5 5.5 0 0 1 12.3 5.1" />
    <path d="M12.3 5.1L13.4 2.6 10.7 3.4" />
  </svg>
);

/** A file's history: a clock face, the standard "history" glyph. */
export const HistoryIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <circle cx="8" cy="8" r="6" />
    <path d="M8 4.8V8L10.3 9.4" />
  </svg>
);
