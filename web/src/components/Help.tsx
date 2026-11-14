import { Fragment, type ReactNode } from "react";
import { X } from "lucide-react";

import { buildHelpSections, type HelpSection } from "../lib/shortcuts.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Sheet, SheetHead } from "../ui/Sheet/Sheet.tsx";
import { closeActiveModal, useUi } from "../store.ts";
import styles from "./Help.module.css";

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
    >
      <SheetHead title="Keyboard" className={styles["help-head"]}>
        <Button variant="ghost" aria-label="Close help" onClick={closeActiveModal}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>
      <section className={styles["help-rules"]} aria-label="Review rules">
        <ul>
          {RULES.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </section>
      {sections.map((section) => (
        <section key={section.title} className={styles["help-section"]}>
          <h4>{section.title}</h4>
          <dl>
            {section.keys.map(([key, description]) => (
              <Fragment key={key}>
                <dt>{key}</dt>
                <dd>{description}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      ))}
    </Sheet>
  );
};
