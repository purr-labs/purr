import { useContext, useId, type ReactNode } from "react";
import type { RabbitHolePlacement } from "@purr/api-types";
import { Check, X } from "lucide-react";
import { css, sva } from "styled-system/css";

import {
  Button,
  Flex,
  Segmented,
  Sheet,
  SheetHead,
  Stack,
  Text,
  Tooltip,
  type SegmentedOption,
} from "@/ui";
import type { ColorVisionPref } from "../lib/colorVision.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import type { IntralineStylePref } from "../lib/intralineStyle.ts";
import { setIntralineStylePref, useIntralineStyle } from "../intralineStyle.ts";
import {
  closeActiveModal,
  resetDiscoveryHints,
  setAutoGroupByBranch,
  setAutoGroupByTitle,
  setRabbitHolePlacement,
  setShowCiAnnotations,
  setPinOpeningLines,
  setShowCurrentBlock,
  setShowDependencyInsights,
  setShowDiscoveryHints,
  setShowKeybar,
  useUi,
} from "../store.ts";
import { offeredAnywhere } from "../lib/accounts.ts";
import { AccountsContext } from "../queries/hosts.ts";
import { SettingsAbout } from "./SettingsAbout.tsx";
import { SettingsAi } from "./SettingsAi.tsx";
import { SettingsIdentities } from "./SettingsIdentities.tsx";
import { SettingsPrivacy } from "./SettingsPrivacy.tsx";
import { SettingsStorage } from "./SettingsStorage.tsx";
import { ThemePicker } from "./ThemePicker.tsx";
import { ThemeToggle } from "./ThemeToggle.tsx";

const settingsSheetClass = css({
  "&[data-surface='sheet']": {
    paddingInline: "0",
  },
});

const settingsHeadClass = css({
  "[data-surface='sheet'] > &": {
    position: "sticky",
    top: "0",
    paddingInline: "6",
    background: "bg.raised",
    zIndex: "raised",
  },
});

const dialogTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
});

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const segmentedGroupRecipe = sva({
  slots: ["root", "item"],
  base: {
    root: {
      display: "flex",
      alignItems: "center",
      height: "controlSm",
      background: "control.bg",
      border: "none",
      borderRadius: "md",
      paddingBlock: "px",
      paddingInline: "px",
      gap: "px",
      boxSizing: "border-box",
    },
    item: {
      font: "[inherit]",
      fontSize: "caption",
      height: "iconXs",
      paddingBlock: "0",
      // oxlint-disable-next-line @pandacss/prefer-token -- 9px horizontal padding matches legacy .settings-section .tree-toggle-btn
      paddingInline: "[9px]",
      border: "none",
      borderRadius: "control",
      background: "transparent",
      color: "text.quiet",
      cursor: "pointer",
      lineHeight: "[1.4]",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      whiteSpace: "nowrap",
      "&:hover": {
        color: "text",
      },
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        background: "control.raised",
        color: "text",
        boxShadow: "segActive",
        fontWeight: "medium",
      },
    },
  },
});

const checkToggleRecipe = sva({
  slots: ["toggle", "box"],
  base: {
    toggle: {
      position: "relative",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      gap: "3",
      whiteSpace: "nowrap",
      font: "[inherit]",
      fontSize: "caption",
      paddingBlock: "2",
      paddingRight: "4.5",
      paddingLeft: "3.5",
      borderRadius: "control",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "hairline",
      background: "transparent",
      color: "text",
      cursor: "pointer",
      height: "auto",
      "&:hover": {
        background: "control.bg",
        borderColor: "border",
      },
      '&[aria-pressed="true"], &[aria-pressed="true"]:hover': {
        background: "control.bg",
        borderColor: "hairline",
        color: "text",
        fontWeight: "medium",
      },
    },
    box: {
      width: "[15px]",
      height: "[15px]",
      borderRadius: "sm",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      background: "bg",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      flex: "none",
      color: "accent.fg",
      "&[data-checked]": {
        background: "accent",
        borderColor: "accent",
      },
    },
  },
});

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

const RABBIT_HOLE_PLACEMENT_OPTIONS: ReadonlyArray<SegmentedOption<RabbitHolePlacement>> = [
  {
    value: "dock",
    label: "Bottom dock",
    tooltip: "Dock the value-flow explorer below the diff",
  },
  {
    value: "peek",
    label: "Floating peek",
    tooltip: "Open as a floating loupe near the selected identifier",
  },
  {
    value: "inspector",
    label: "Inspector tab",
    tooltip: "Open inside the right-hand Inspector column",
  },
];

/**
 * The "Show CI annotations" toggle, offered where any server's provider has CI annotations.
 * It reads the servers' accounts itself, so only the open sheet does.
 */
const CiAnnotationsSetting = (): ReactNode => {
  const offered = offeredAnywhere(useContext(AccountsContext))?.ciAnnotations === true;
  const showCiAnnotations = useUi((state) => state.showCiAnnotations);
  const checkClasses = checkToggleRecipe();
  if (!offered) return null;
  return (
    <>
      <Flex>
        <button
          type="button"
          className={checkClasses.toggle}
          aria-pressed={showCiAnnotations}
          onClick={() => setShowCiAnnotations(!showCiAnnotations)}
        >
          <span
            className={checkClasses.box}
            data-checked={showCiAnnotations ? "" : undefined}
            aria-hidden="true"
          >
            {showCiAnnotations && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
          </span>
          Show CI annotations in the diff
        </button>
      </Flex>
      <Text as="div" size="caption" tone="muted">
        Show line annotations from completed CI check runs directly in the diff.
      </Text>
    </>
  );
};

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
  const showDependencyInsights = useUi((state) => state.showDependencyInsights);
  const pinOpeningLines = useUi((state) => state.pinOpeningLines);
  const showCurrentBlock = useUi((state) => state.showCurrentBlock);
  const rabbitHolePlacement = useUi((state) => state.rabbitHolePlacement);
  const showKeybar = useUi((state) => state.showKeybar);
  const showDiscoveryHints = useUi((state) => state.showDiscoveryHints);
  const dismissedHints = useUi((state) => state.dismissedHints);
  const titleId = useId();
  const segClasses = segmentedGroupRecipe();
  const checkClasses = checkToggleRecipe();

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
      variant="settings"
      exclusiveModal
      trap="manual"
      aria-modal="true"
      aria-label="Settings"
      aria-labelledby={titleId}
      className={settingsSheetClass}
    >
      <SheetHead
        title={
          <div id={titleId} role="heading" aria-level={2} className={dialogTitleClass}>
            Settings
          </div>
        }
        className={settingsHeadClass}
      >
        <Button variant="ghost" aria-label="Close settings" onClick={close}>
          <X size={16} aria-hidden="true" />
        </Button>
      </SheetHead>
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <SettingsIdentities />
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Theme
          </div>
          <Flex data-settings-toggle-row="">
            <ThemeToggle />
          </Flex>
          <ThemePicker />
        </Stack>
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Color vision
          </div>
          <Flex data-settings-toggle-row="">
            <div className={segClasses.root} role="group" aria-label="Color vision">
              {COLOR_VISION_OPTIONS.map((option) => (
                <Tooltip key={option.pref} content={option.title}>
                  <button
                    type="button"
                    className={segClasses.item}
                    aria-pressed={colorVisionPref === option.pref}
                    onClick={() => setColorVisionPref(option.pref)}
                  >
                    {option.label}
                  </button>
                </Tooltip>
              ))}
            </div>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Recolors diff additions/deletions (and the status, checks, and review chips that reuse
            the same hues) from red/green to blue/orange — easier to tell apart with the common
            forms of red-green color blindness.
          </Text>
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Changed words
          </div>
          <Flex data-settings-toggle-row="">
            <div className={segClasses.root} role="group" aria-label="Changed words">
              {INTRALINE_STYLE_OPTIONS.map((option) => (
                <Tooltip key={option.pref} content={option.title}>
                  <button
                    type="button"
                    className={segClasses.item}
                    aria-pressed={intralineStylePref === option.pref}
                    onClick={() => setIntralineStylePref(option.pref)}
                  >
                    {option.label}
                  </button>
                </Tooltip>
              ))}
            </div>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            How changed words within an added or deleted line are emphasised.
          </Text>
        </Stack>
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Tab grouping
          </div>
          <Flex>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={autoGroupByBranch}
              onClick={() => setAutoGroupByBranch(!autoGroupByBranch)}
            >
              <span
                className={checkClasses.box}
                data-checked={autoGroupByBranch ? "" : undefined}
                aria-hidden="true"
              >
                {autoGroupByBranch && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Auto-group open PRs that share a branch
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Automatically groups open pull requests across repositories that share the same branch
            name.
          </Text>
          <Flex css={{ paddingTop: "4" }}>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={autoGroupByTitle}
              onClick={() => setAutoGroupByTitle(!autoGroupByTitle)}
            >
              <span
                className={checkClasses.box}
                data-checked={autoGroupByTitle ? "" : undefined}
                aria-hidden="true"
              >
                {autoGroupByTitle && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Auto-group open PRs that share a title
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Automatically groups open pull requests across repositories that share the same PR
            title.
          </Text>
        </Stack>
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Diff display
          </div>
          <CiAnnotationsSetting />
          <Flex>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={showDependencyInsights}
              onClick={() => setShowDependencyInsights(!showDependencyInsights)}
            >
              <span
                className={checkClasses.box}
                data-checked={showDependencyInsights ? "" : undefined}
                aria-hidden="true"
              >
                {showDependencyInsights && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Show dependency insights in the diff
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Show health, security and end-of-life facts for the dependencies a PR changes, directly
            in the diff.
          </Text>
          <Flex>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={pinOpeningLines}
              onClick={() => setPinOpeningLines(!pinOpeningLines)}
            >
              <span
                className={checkClasses.box}
                data-checked={pinOpeningLines ? "" : undefined}
                aria-hidden="true"
              >
                {pinOpeningLines && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Pin opening lines
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Keep the start of the current block in view while you scroll.
          </Text>
          <Flex>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={showCurrentBlock}
              onClick={() => setShowCurrentBlock(!showCurrentBlock)}
            >
              <span
                className={checkClasses.box}
                data-checked={showCurrentBlock ? "" : undefined}
                aria-hidden="true"
              >
                {showCurrentBlock && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Show the current block
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Draw a line down the block you point at.
          </Text>
        </Stack>
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Value flow placement
          </div>
          <Flex>
            <Segmented
              aria-label="Value flow placement"
              value={rabbitHolePlacement}
              onValueChange={setRabbitHolePlacement}
              options={RABBIT_HOLE_PLACEMENT_OPTIONS}
            />
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Where the Value Flow explorer opens when tracing an identifier.
          </Text>
        </Stack>
        <Stack gap="4">
          <div role="heading" aria-level={3} className={sectionTitleClass}>
            Keyboard &amp; hints
          </div>
          <Flex>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={showKeybar}
              onClick={() => setShowKeybar(!showKeybar)}
            >
              <span
                className={checkClasses.box}
                data-checked={showKeybar ? "" : undefined}
                aria-hidden="true"
              >
                {showKeybar && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Show shortcut hint bar
            </button>
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Shows a compact bar at the bottom of the window with shortcuts for the active view.
          </Text>
          <Flex css={{ alignItems: "center", gap: "3", flexWrap: "wrap" }}>
            <button
              type="button"
              className={checkClasses.toggle}
              aria-pressed={showDiscoveryHints}
              onClick={() => setShowDiscoveryHints(!showDiscoveryHints)}
            >
              <span
                className={checkClasses.box}
                data-checked={showDiscoveryHints ? "" : undefined}
                aria-hidden="true"
              >
                {showDiscoveryHints && <Check size={11} strokeWidth={2.5} aria-hidden="true" />}
              </span>
              Show contextual workflow hints
            </button>
            {showDiscoveryHints && dismissedHints.length > 0 && (
              <Button variant="ghost" size="sm" onClick={resetDiscoveryHints}>
                Reset dismissed hints
              </Button>
            )}
          </Flex>
          <Text as="div" size="caption" tone="muted">
            Shows inline tips the first time you open a multi-commit PR, receive a force-push
            carry-over, or have a queue of unresolved review threads.
          </Text>
        </Stack>
        <SettingsAi />
        <SettingsStorage />
        <SettingsPrivacy />
        <SettingsAbout />
      </Stack>
    </Sheet>
  );
};
