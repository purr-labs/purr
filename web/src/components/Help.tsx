import { Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, X } from "lucide-react";
import { css } from "styled-system/css";
import { visuallyHidden } from "styled-system/patterns";

import { Badge, Button, Kbd, Segmented, Sheet, SheetHead } from "@/ui";
import {
  GUIDE_CARDS,
  type GuideTryActionId,
  type HelpTab,
  unseenReleases,
  visibleReleases,
} from "../lib/discovery.ts";
import { buildHelpSections, shortcutText } from "../lib/shortcuts.ts";
import { CachedAuthContext } from "../queries/auth.ts";
import { navigateUnreviewed } from "../reviewNavigation.ts";
import {
  closeActiveModal,
  markGuideSeen,
  markReleasesSeen,
  openCommandPalette,
  toggleInbox,
  useUi,
} from "../store.ts";

const helpSheetClass = css({
  "&[data-surface='sheet']": {
    display: "block",
    paddingInline: "0",
    paddingBottom: "0",
  },
});

const helpHeadClass = css({
  "[data-surface='sheet'] > &": {
    position: "sticky",
    top: "0",
    paddingInline: "7",
    background: "bg.raised",
    zIndex: "raised",
  },
});

const whatsNewTabLabelClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
});

const helpTabPanelClass = css({
  display: "flex",
  flexDirection: "column",
  paddingTop: "3",
  paddingBottom: "6",
  paddingInline: "7",
});

const guideCardClass = css({
  display: "flex",
  flexDirection: "column",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  paddingBlock: "3",
  "&:last-child": {
    borderBottomWidth: "0",
  },
});

const guideTriggerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  width: "full",
  paddingBlock: "2",
  paddingInline: "0",
  background: "transparent",
  borderWidth: "0",
  borderStyle: "solid",
  borderColor: "transparent",
  color: "text",
  cursor: "pointer",
  textAlign: "left",
  font: "[inherit]",
  "&:hover": {
    color: "accent",
  },
});

const guideTitleWrapClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
});

const guideChevronClass = css({
  flex: "none",
  color: "text.muted",
});

const guideTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  color: "inherit",
});

const kbdClusterClass = css({
  display: "inline-flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1.5",
  flex: "none",
});

const guideBodyClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3.5",
  paddingTop: "2",
  paddingBottom: "2",
  paddingInlineStart: "6",
});

const guideTextClass = css({
  fontSize: "caption",
  color: "text.muted",
  lineHeight: "[1.5]",
});

const diagramClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2.5",
  background: "bg.sunken",
  borderRadius: "control",
  paddingBlock: "3",
  paddingInline: "4",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline.soft",
});

const diagramRowClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  flexWrap: "wrap",
});

const diagramRowDividerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  flexWrap: "wrap",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline.soft",
  paddingTop: "2.5",
});

const diagramLeftClass = css({
  fontSize: "caption",
  color: "text",
});

const diagramRightClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
});

const reviewedCheckBoxClass = css({
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: "[14px]",
  height: "[14px]",
  borderRadius: "xs",
  background: "commentPin.bg",
  color: "commentPin.fg",
  flex: "none",
});

const diagramStatusLabelClass = css({
  fontSize: "small",
  fontWeight: "medium",
  color: "text.muted",
});

const actionRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
});

const helpGridClass = css({
  display: "grid",
  gridTemplateColumns: "[max-content 1fr]",
  rowGap: "5.5",
  paddingTop: "5.5",
  paddingBottom: "6",
  paddingInline: "7",
});

const helpRulesClass = css({
  gridColumn: "1 / -1",
});

const helpRulesListClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  // oxlint-disable-next-line @pandacss/prefer-token -- 18px bullet indent preserves legacy .help-rules ul geometry
  paddingLeft: "[18px]",
  color: "text.muted",
});

const helpRuleItemClass = css({
  display: "list-item",
  listStyleType: "disc",
});

const helpSectionClass = css({
  gridColumn: "1 / -1",
  display: "grid",
  gridTemplateColumns: "subgrid",
  rowGap: "3",
});

const helpSectionTitleClass = css({
  gridColumn: "1 / -1",
  paddingBottom: "3",
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const helpListClass = css({
  gridColumn: "1 / -1",
  display: "grid",
  gridTemplateColumns: "subgrid",
  columnGap: "6",
  rowGap: "3",
});

const helpKeyClass = css({
  fontFamily: "mono",
  color: "accent",
  whiteSpace: "nowrap",
});

const helpDescClass = css({
  color: "text.muted",
});

const releaseItemClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2.5",
  paddingBlock: "4",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  "&:last-child": {
    borderBottomWidth: "0",
  },
});

const releaseMetaClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
});

const releaseVersionClass = css({
  fontSize: "small",
  fontFamily: "mono",
  color: "text.muted",
});

const releaseDateClass = css({
  fontSize: "small",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const releaseTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
});

const releaseDescClass = css({
  fontSize: "caption",
  color: "text.muted",
  lineHeight: "[1.5]",
});

const releaseFooterClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  flexWrap: "wrap",
  paddingTop: "1",
});

/**
 * The review rules the sheet states above the keymap (spec §7.5). Plain
 * text: keys are named in the keymap below, and a `<kbd>` here would repeat
 * one.
 */
export const RULES: string[] = [
  "Reviewing a line counts in every view.",
  'When a push removes or undoes something you reviewed, All changes lists it under "changed since review" until you review that change.',
  "Lines a push removed after you reviewed them show folded where the code was; Removed hides and shows them.",
  "u undoes your last review action; press it again to go further back.",
];

const defaultExpandedCards = (): ReadonlySet<string> =>
  new Set(GUIDE_CARDS.slice(0, 2).map((card) => card.id));

const runGuideAction = (actionId: GuideTryActionId): void => {
  closeActiveModal();
  if (actionId === "next-unreviewed") {
    void navigateUnreviewed(1);
  } else if (actionId === "toggle-inbox") {
    toggleInbox();
  }
};

/**
 * The Help sheet (`?`): Guide, Keyboard Shortcuts, and What's New.
 * Drops from the toolbar as a Base UI Dialog sheet.
 */
export const Help = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "help");
  const helpInitialTab = useUi((state) => state.helpInitialTab);
  const seenReleaseIds = useUi((state) => state.seenReleaseIds);
  const pr = useUi((state) => state.pr);
  const activeCommit = useUi((state) => state.activeCommit);
  const panels = useUi((state) => state.panels);

  const [tab, setTab] = useState<HelpTab>(() => helpInitialTab ?? "shortcuts");
  const [expandedCards, setExpandedCards] = useState<ReadonlySet<string>>(defaultExpandedCards);
  const [unseenIdsOnOpen, setUnseenIdsOnOpen] = useState<ReadonlySet<string>>(() =>
    open ? new Set(unseenReleases(seenReleaseIds).map((r) => r.id)) : new Set(),
  );

  const prevOpenRef = useRef(open);
  const prevInitialTabRef = useRef(helpInitialTab);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    const initialChangedWhileOpen = open && helpInitialTab !== prevInitialTabRef.current;
    prevOpenRef.current = open;
    prevInitialTabRef.current = helpInitialTab;

    if (!open) return;

    let activeTab = tab;
    if (justOpened) {
      const initial = helpInitialTab ?? "shortcuts";
      activeTab = initial;
      setTab(initial);
      setExpandedCards(defaultExpandedCards());
      setUnseenIdsOnOpen(new Set(unseenReleases(useUi.getState().seenReleaseIds).map((r) => r.id)));
    } else if (initialChangedWhileOpen) {
      const nextTab = helpInitialTab ?? "shortcuts";
      activeTab = nextTab;
      setTab(nextTab);
    }

    if (activeTab === "guide") {
      markGuideSeen();
    } else if (activeTab === "whats-new") {
      markReleasesSeen();
    }
  }, [open, helpInitialTab, tab]);

  // Derived from the canonical shortcut registry (`lib/shortcuts.ts`), so Help, tooltips and
  // runtime handlers share one source of truth, for the provider the host's column describes.
  const sections = buildHelpSections(useContext(CachedAuthContext)?.capabilities);
  const releases = visibleReleases();
  const unseenCount = unseenReleases(seenReleaseIds).length;

  const activePanel = panels.panels.find((p) => p.id === panels.active) ?? panels.panels[0];
  const activePanelKind = activePanel ? (activePanel.kind ?? "diff") : undefined;

  const canShowTryAction = (actionId: GuideTryActionId | undefined): boolean => {
    if (!actionId || pr === null || activeCommit !== null) return false;
    if (actionId === "next-unreviewed") return activePanelKind === "diff";
    return true;
  };

  const toggleGuideCard = (id: string): void => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) closeActiveModal();
      }}
      variant="help"
      exclusiveModal
      trap="manual"
      aria-label="Help"
      className={helpSheetClass}
    >
      <SheetHead
        title={
          <Segmented
            aria-label="Help sections"
            value={tab}
            onValueChange={setTab}
            options={[
              { value: "guide", label: "Guide" },
              { value: "shortcuts", label: "Shortcuts" },
              {
                value: "whats-new",
                label: (
                  <span className={whatsNewTabLabelClass}>
                    <span>What&apos;s new</span>
                    {unseenCount > 0 && (
                      <Badge tone="accent" size="sm" data-whats-new-count="">
                        {unseenCount}
                      </Badge>
                    )}
                  </span>
                ),
              },
            ]}
          />
        }
        className={helpHeadClass}
      >
        <Button variant="ghost" aria-label="Close help" onClick={closeActiveModal}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>

      {tab === "guide" && (
        <div data-help-tab="guide" className={helpTabPanelClass}>
          {GUIDE_CARDS.map((card) => {
            const expanded = expandedCards.has(card.id);
            return (
              <section key={card.id} data-guide-card={card.id} className={guideCardClass}>
                <button
                  type="button"
                  aria-expanded={expanded}
                  className={guideTriggerClass}
                  onClick={() => toggleGuideCard(card.id)}
                >
                  <span className={guideTitleWrapClass}>
                    {expanded ? (
                      <ChevronDown size={14} className={guideChevronClass} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={14} className={guideChevronClass} aria-hidden="true" />
                    )}
                    <span className={guideTitleClass}>{card.title}</span>
                  </span>
                  <span className={kbdClusterClass}>
                    {card.shortcutIds.map((id) => (
                      <Kbd key={id} variant="tooltip">
                        {shortcutText(id)}
                      </Kbd>
                    ))}
                  </span>
                </button>
                {expanded && (
                  <div className={guideBodyClass}>
                    <p className={guideTextClass}>{card.body}</p>
                    {card.id === "commits-and-rebase" && (
                      <div className={diagramClass} data-rebase-diagram="">
                        <div className={diagramRowClass}>
                          <span className={diagramLeftClass}>Commit 1 + Commit 2 reviewed</span>
                          <span className={diagramRightClass}>
                            <span className={reviewedCheckBoxClass} aria-hidden="true">
                              <Check size={10} strokeWidth={2.5} />
                            </span>
                            <span className={diagramStatusLabelClass}>All changes</span>
                          </span>
                        </div>
                        <div className={diagramRowDividerClass}>
                          <span className={diagramLeftClass}>
                            Author rebases &amp; edits 2 files
                          </span>
                          <Badge tone="accent" size="sm">
                            Since my review · 2 files
                          </Badge>
                        </div>
                      </div>
                    )}
                    {canShowTryAction(card.tryAction?.id) && card.tryAction && (
                      <div className={actionRowClass}>
                        <Button size="sm" onClick={() => runGuideAction(card.tryAction!.id)}>
                          {card.tryAction.label}
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {tab === "shortcuts" && (
        <div data-help-tab="shortcuts" className={helpGridClass}>
          <div role="heading" aria-level={3} className={visuallyHidden()}>
            Keyboard
          </div>
          <section className={helpRulesClass} aria-label="Review rules">
            <div role="list" className={helpRulesListClass}>
              {RULES.map((rule) => (
                <div role="listitem" key={rule} className={helpRuleItemClass}>
                  {rule}
                </div>
              ))}
            </div>
          </section>
          {sections.map((section) => (
            <section key={section.title} className={helpSectionClass}>
              <div role="heading" aria-level={4} className={helpSectionTitleClass}>
                {section.title}
              </div>
              <dl className={helpListClass}>
                {section.keys.map(([key, description]) => (
                  <Fragment key={key}>
                    <dt className={helpKeyClass}>{key}</dt>
                    <dd className={helpDescClass}>{description}</dd>
                  </Fragment>
                ))}
              </dl>
            </section>
          ))}
        </div>
      )}

      {tab === "whats-new" && (
        <div data-help-tab="whats-new" className={helpTabPanelClass}>
          {releases.map((item) => {
            const isNew = unseenIdsOnOpen.has(item.id);
            return (
              <article key={item.id} data-release-id={item.id} className={releaseItemClass}>
                <div className={releaseMetaClass}>
                  {isNew ? (
                    <Badge tone="accent" size="sm">
                      {`New · v${item.version}`}
                    </Badge>
                  ) : (
                    <span className={releaseVersionClass}>{`v${item.version}`}</span>
                  )}
                  <span className={releaseDateClass}>{item.date}</span>
                </div>
                <div className={releaseTitleClass}>{item.title}</div>
                <p className={releaseDescClass}>{item.description}</p>
                {(item.shortcutIds.length > 0 || item.actionId === "open-commands") && (
                  <div className={releaseFooterClass}>
                    <span className={kbdClusterClass}>
                      {item.shortcutIds.map((id) => (
                        <Kbd key={id} variant="tooltip">
                          {shortcutText(id)}
                        </Kbd>
                      ))}
                    </span>
                    {item.actionId === "open-commands" && item.actionLabel && (
                      <Button size="sm" onClick={openCommandPalette}>
                        {item.actionLabel}
                      </Button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </Sheet>
  );
};
