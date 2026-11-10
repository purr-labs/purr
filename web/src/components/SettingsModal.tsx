import { useId, type ReactNode } from "react";
import { X } from "lucide-react";

import type { ColorVisionPref } from "../lib/colorVision.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import type { IntralineStylePref } from "../lib/intralineStyle.ts";
import { setIntralineStylePref, useIntralineStyle } from "../intralineStyle.ts";
import {
  closeActiveModal,
  setAutoGroupByBranch,
  setAutoGroupByTitle,
  setShowCiAnnotations,
  setShowDependencyInsights,
  useUi,
} from "../store.ts";
import { Button } from "../ui/Button/Button.tsx";
import { Sheet, SheetHead } from "../ui/Sheet/Sheet.tsx";
import { SettingsAccount } from "./SettingsAccount.tsx";
import { SettingsPrivacy } from "./SettingsPrivacy.tsx";
import { SettingsStorage } from "./SettingsStorage.tsx";
import { ThemePicker } from "./ThemePicker.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { Tooltip } from "./Tooltip.tsx";
import styles from "./SettingsModal.module.css";

const close = (): void => closeActiveModal();

const COLOR_VISION_OPTIONS: Array<{ pref: ColorVisionPref; label: string; title: string }> = [
  { pref: "default", label: "Default", title: "Standard red/green diff colors" },
  {
    pref: "colorblind",
    label: "Color blind",
    title:
      "Blue/orange diff colors instead of red/green — easier to tell apart with deuteranopia or protanopia",
  },
];

const INTRALINE_STYLE_OPTIONS: Array<{
  pref: IntralineStylePref;
  label: string;
  title: string;
}> = [
  {
    pref: "background",
    label: "Background",
    title: "Emphasise changed words with a shaded background fill",
  },
  {
    pref: "outline",
    label: "Outline",
    title: "Emphasise changed words with a 1px inset outline and no fill",
  },
];

/**
 * The Settings sheet (⌘,): app-wide preferences for appearance (mode + family)
 * and color vision, plus local cache storage management.
 * Rendered as a Base UI Dialog dropping from the toolbar.
 */
export const SettingsModal = (): ReactNode => {
  const open = useUi((state) => state.activeModal === "settings");
  const colorVisionPref = useColorVision((state) => state.pref);
  const intralineStylePref = useIntralineStyle((state) => state.pref);
  const autoGroupByBranch = useUi((state) => state.autoGroupByBranch);
  const autoGroupByTitle = useUi((state) => state.autoGroupByTitle);
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const titleId = useId();

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
      variant="settings"
      trap="manual"
      aria-modal="true"
      aria-label="Settings"
      aria-labelledby={titleId}
    >
      <SheetHead
        title={<h2 id={titleId}>Settings</h2>}
        className={styles["settings-dialog-header"]}
      >
        <Button variant="ghost" aria-label="Close settings" onClick={close}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>
      <SettingsAccount />
      <section className={styles["settings-section"]}>
        <h3>Theme</h3>
        <div className={styles["settings-toggle-row"]}>
          <ThemeToggle />
        </div>
        <ThemePicker />
      </section>
      <section className={styles["settings-section"]}>
        <h3>Color vision</h3>
        <div className={styles["settings-toggle-row"]}>
          <div className="tree-toggle" role="group" aria-label="Color vision">
            {COLOR_VISION_OPTIONS.map((option) => (
              <Tooltip key={option.pref} content={option.title}>
                <button
                  type="button"
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={colorVisionPref === option.pref}
                  onClick={() => setColorVisionPref(option.pref)}
                >
                  {option.label}
                </button>
              </Tooltip>
            ))}
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          Recolors diff additions/deletions (and the status, checks, and review chips that reuse the
          same hues) from red/green to blue/orange — easier to tell apart with the common forms of
          red-green color blindness.
        </p>
        <h3>Changed words</h3>
        <div className={styles["settings-toggle-row"]}>
          <div className="tree-toggle" role="group" aria-label="Changed words">
            {INTRALINE_STYLE_OPTIONS.map((option) => (
              <Tooltip key={option.pref} content={option.title}>
                <button
                  type="button"
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={intralineStylePref === option.pref}
                  onClick={() => setIntralineStylePref(option.pref)}
                >
                  {option.label}
                </button>
              </Tooltip>
            ))}
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          How changed words within an added or deleted line are emphasised.
        </p>
      </section>
      <section className={styles["settings-section"]}>
        <h3>Tab grouping</h3>
        <div className={styles["settings-branch-toggle-row"]}>
          <div className="tree-toggle" role="group" aria-label="Auto-group by branch">
            <button
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={autoGroupByBranch}
              onClick={() => setAutoGroupByBranch(!autoGroupByBranch)}
            >
              Auto-group open PRs that share a branch
            </button>
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          Automatically groups open pull requests across repositories that share the same branch
          name.
        </p>
        <div className={styles["settings-branch-toggle-row"]} style={{ marginTop: 8 }}>
          <div className="tree-toggle" role="group" aria-label="Auto-group by PR title">
            <button
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={autoGroupByTitle}
              onClick={() => setAutoGroupByTitle(!autoGroupByTitle)}
            >
              Auto-group open PRs that share a title
            </button>
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          Automatically groups open pull requests across repositories that share the same PR title.
        </p>
      </section>
      <section className={styles["settings-section"]}>
        <h3>Diff display</h3>
        <div className={styles["settings-branch-toggle-row"]}>
          <div className="tree-toggle" role="group" aria-label="CI check annotations">
            <button
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={showCiAnnotations}
              onClick={() => setShowCiAnnotations(!showCiAnnotations)}
            >
              Show CI annotations in the diff
            </button>
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          Show line annotations from completed CI check runs directly in the diff.
        </p>
        <div className={styles["settings-branch-toggle-row"]}>
          <div className="tree-toggle" role="group" aria-label="Dependency insights">
            <button
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={showDependencyInsights}
              onClick={() => setShowDependencyInsights(!showDependencyInsights)}
            >
              Show dependency insights in the diff
            </button>
          </div>
        </div>
        <p className={styles["settings-hint"]}>
          Show health, security and end-of-life facts for the dependencies a PR changes, directly in
          the diff.
        </p>
      </section>
      <SettingsStorage />
      <SettingsPrivacy />
    </Sheet>
  );
};
