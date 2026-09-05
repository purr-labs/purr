import type { ReactNode } from "react";

// Small inline SVGs for the header's icon buttons — same convention as
// `OfflineIndicator.tsx`'s `CloudOffIcon` (a 16x16 viewBox, stroked in
// `currentColor`, no icon-library dependency): every one of these is
// `aria-hidden`, because the button that wraps it always carries its own
// `aria-label` — the icon is decoration, the label is the accessible name.
// Shapes follow the industry-standard glyph for each action (Octicons'
// inbox/note/search/sync/history are the closest ecosystem precedent) rather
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

/**
 * Notes: a page with text lines, Octicons' `note` glyph. Deliberately NOT a
 * tag — this used to be a price tag, back when the feature was called
 * "labels"; a tag now means GitHub's PR labels and nothing else, and the
 * header would otherwise show the same glyph as the browser's label chips.
 */
export const NoteIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <rect x="2" y="3" width="12" height="10" rx="1.5" />
    <path d="M4.5 6.5H11.5" />
    <path d="M4.5 9H11.5" />
    <path d="M4.5 11.5H8.5" />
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

/**
 * Octicon `gear-16`, the settings cogwheel. Path data is the unmodified Octicon `gear-16` glyph.
 */
export const GearIcon = (): ReactNode => (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <path d="M8 0a8.2 8.2 0 0 1 .701.031C9.444.095 9.99.645 10.16 1.29l.288 1.107c.018.066.079.158.212.224.231.114.454.243.668.386.123.082.233.09.299.071l1.103-.303c.644-.176 1.392.021 1.82.63.27.385.506.792.704 1.218.315.675.111 1.422-.364 1.891l-.814.806c-.049.048-.098.147-.088.294.016.257.016.515 0 .772-.01.147.038.246.088.294l.814.806c.475.469.679 1.216.364 1.891a7.977 7.977 0 0 1-.704 1.217c-.428.61-1.176.807-1.82.63l-1.102-.302c-.067-.019-.177-.011-.3.071a5.909 5.909 0 0 1-.668.386c-.133.066-.194.158-.211.224l-.29 1.106c-.168.646-.715 1.196-1.458 1.26a8.006 8.006 0 0 1-1.402 0c-.743-.064-1.289-.614-1.458-1.26l-.289-1.106c-.018-.066-.079-.158-.212-.224a5.738 5.738 0 0 1-.668-.386c-.123-.082-.233-.09-.299-.071l-1.103.303c-.644.176-1.392-.021-1.82-.63a8.12 8.12 0 0 1-.704-1.218c-.315-.675-.111-1.422.363-1.891l.815-.806c.05-.048.098-.147.088-.294a6.214 6.214 0 0 1 0-.772c.01-.147-.038-.246-.088-.294l-.815-.806C.635 6.045.431 5.298.746 4.623a7.92 7.92 0 0 1 .704-1.217c.428-.61 1.176-.807 1.82-.63l1.102.302c.067.019.177.011.3-.071.214-.143.437-.272.668-.386.133-.066.194-.158.211-.224l.29-1.106C6.009.645 6.556.095 7.299.03 7.53.01 7.764 0 8 0Zm-.571 1.525c-.036.003-.108.036-.137.146l-.289 1.105c-.147.561-.549.967-.998 1.189-.173.086-.34.183-.5.29-.417.278-.97.423-1.529.27l-1.103-.303c-.109-.03-.175.016-.195.045-.22.312-.412.644-.573.99-.014.031-.021.11.059.19l.815.806c.411.406.562.957.53 1.456a4.709 4.709 0 0 0 0 .582c.032.499-.119 1.05-.53 1.456l-.815.806c-.081.08-.073.159-.059.19.162.346.353.677.573.989.02.03.085.076.195.046l1.102-.303c.56-.153 1.113-.008 1.53.27.161.107.328.204.501.29.447.222.85.629.997 1.189l.289 1.105c.029.109.101.143.137.146a6.6 6.6 0 0 0 1.142 0c.036-.003.108-.036.137-.146l.289-1.105c.147-.561.549-.967.998-1.189.173-.086.34-.183.5-.29.417-.278.97-.423 1.529-.27l1.103.303c.109.029.175-.016.195-.045.22-.313.411-.644.573-.99.014-.031.021-.11-.059-.19l-.815-.806c-.411-.406-.562-.957-.53-1.456a4.709 4.709 0 0 0 0-.582c-.032-.499.119-1.05.53-1.456l.815-.806c.081-.08.073-.159.059-.19a6.464 6.464 0 0 0-.573-.989c-.02-.03-.085-.076-.195-.046l-1.102.303c-.56.153-1.113.008-1.53-.27a4.44 4.44 0 0 0-.501-.29c-.447-.222-.85-.629-.997-1.189l-.289-1.105c-.029-.11-.101-.143-.137-.146a6.6 6.6 0 0 0-1.142 0ZM11 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9.5 8a1.5 1.5 0 1 0-3.001.001A1.5 1.5 0 0 0 9.5 8Z" />
  </svg>
);

/**
 * Octicon `comment-discussion-16`, the conversation glyph — two overlapping
 * speech bubbles. Path data is the unmodified Octicon glyph, filled like
 * `GearIcon` rather than stroked (Octicons are solid shapes).
 */
export const CommentDiscussionIcon = (): ReactNode => (
  <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor">
    <path d="M1.75 1h8.5c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 10.25 10H7.061l-2.574 2.573A1.458 1.458 0 0 1 2 11.543V10h-.25A1.75 1.75 0 0 1 0 8.25v-5.5C0 1.784.784 1 1.75 1ZM1.5 2.75v5.5c0 .138.112.25.25.25h1a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h3.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25h-8.5a.25.25 0 0 0-.25.25Zm13 2a.25.25 0 0 0-.25-.25h-.5a.75.75 0 0 1 0-1.5h.5c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 14.25 12H14v1.543a1.458 1.458 0 0 1-2.487 1.03L9.22 12.28a.749.749 0 0 1 .53-1.28c.199 0 .389.079.53.22l2.22 2.22v-2.19a.75.75 0 0 1 .75-.75h1a.25.25 0 0 0 .25-.25Z" />
  </svg>
);

export const FileIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <path d="M7 5h5" />
    <path d="M7 8h5" />
    <path d="M7 11h5" />
    <circle cx="3.5" cy="5" r="1" />
    <circle cx="3.5" cy="8" r="1" />
    <circle cx="3.5" cy="11" r="1" />
  </svg>
);

export const SizeIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <line x1="4" y1="12" x2="12" y2="4" />
    <circle cx="5" cy="5" r="1.5" />
    <circle cx="11" cy="11" r="1.5" />
  </svg>
);

export const CodeIcon = (): ReactNode => (
  <svg {...ICON_PROPS} className="btn-icon">
    <polyline points="4 5 1 8 4 11" />
    <polyline points="12 5 15 8 12 11" />
    <line x1="6" y1="11" x2="10" y2="5" />
    <circle cx="7" cy="6" r="1" />
    <circle cx="9" cy="10" r="1" />
  </svg>
);
