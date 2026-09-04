// Shared "does this click mean open in a new split panel?" detection, used by
// every file-reference click target (file-tree rows, Labels-panel jumps,
// folder-view section headers, …). ctrl/⌘-click and middle-click both mean
// the same thing: don't navigate the active panel, open a new one beside it
// instead — but they're checked on DIFFERENT events (see below), so they're
// two separate helpers rather than one that also matches `button`.

/** The subset of a mouse event these helpers need — real events satisfy this structurally. */
export interface SplitClickEvent {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly button: number;
}

/**
 * True when a `click` should open its target in a new split panel rather
 * than navigate in place: ctrl/⌘-click. Restricted to the primary button
 * (belt-and-braces: browsers already only fire `click` for it) so it never
 * matches a modified NON-primary click — e.g. macOS's ctrl+click, which is
 * the OS's secondary-click gesture (button 2, `ctrlKey: true`, no `click`
 * event at all) and must open the context menu, not a split, if it ever did
 * reach a click handler; same for a ctrl/⌘+right-click on other platforms.
 */
export const isSplitClick = (event: SplitClickEvent): boolean =>
  event.button === 0 && (event.ctrlKey || event.metaKey);

/**
 * True when an `auxclick` is the middle button — checked on `auxclick`
 * (never `click`) since browsers don't fire `click` for non-primary
 * buttons. Deliberately ignores modifiers: `auxclick` fires for ANY
 * non-primary button, including a modified right-click opening a context
 * menu, which must NOT also open a split underneath it.
 */
export const isMiddleClick = (event: SplitClickEvent): boolean => event.button === 1;
