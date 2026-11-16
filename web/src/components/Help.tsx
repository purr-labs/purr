import { Fragment, type ReactNode } from "react";
import { X } from "lucide-react";
import { css } from "styled-system/css";

import { buildHelpSections, type HelpSection } from "../lib/shortcuts.ts";
import { Button, Sheet, SheetHead } from "@/ui";
import { closeActiveModal, useUi } from "../store.ts";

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

/**
 * Derived directly from the canonical shortcut registry (`lib/shortcuts.ts`),
 * so Help, tooltips, and runtime handlers share one source of truth and can
 * never drift apart. Every entry here is also exercised end-to-end against its
 * real owning component in `Help.test.tsx`.
 */
export const SECTIONS: HelpSection[] = buildHelpSections();

/**
 * The review rules the sheet states above the keymap (spec §7.5). Plain
 * text: keys are named in the keymap below, and a `<kbd>` here would repeat
 * one.
 */
export const RULES: string[] = [
  "Reviewing a line counts in every view.",
  'When a push removes or undoes something you reviewed, All changes lists it under "changed since review" until you review that change.',
  "u undoes your last review action; press it again to go further back.",
];

/**
 * The Help sheet (?): keyboard shortcut reference.
 * Drops from the toolbar as a Base UI Dialog sheet.
 */
export const Help = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "help");
  const sections = buildHelpSections();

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
      <SheetHead title="Keyboard" className={helpHeadClass}>
        <Button variant="ghost" aria-label="Close help" onClick={closeActiveModal}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>
      <div className={helpGridClass}>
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
            <div className={helpListClass}>
              {section.keys.map(([key, description]) => (
                <Fragment key={key}>
                  <span className={helpKeyClass}>{key}</span>
                  <span className={helpDescClass}>{description}</span>
                </Fragment>
              ))}
            </div>
          </section>
        ))}
      </div>
    </Sheet>
  );
};
