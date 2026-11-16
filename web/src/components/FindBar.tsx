import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { css } from "styled-system/css";
import { Button, IconButton } from "@/ui";
import { matchesShortcut, useDocumentShortcuts, withShortcut } from "../lib/shortcuts.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { Tooltip } from "./Tooltip.tsx";
import { queryProblem } from "@purr/search-query";
import { FIND_CAP, indexOfCurrent } from "../lib/find.ts";
import { queryProblemText } from "../lib/searchSheet.ts";
import { findController } from "../lib/findController.ts";
import { onSplitStrip } from "../lib/findGeometry.ts";
import {
  activeFindPanelId,
  getFindSurface,
  panelPlace,
  subscribeFindSurfaces,
} from "../lib/findSources.ts";
import { useUi } from "../store.ts";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

const findBarClass = css({
  position: "absolute",
  right: "[calc(var(--find-inset-right, 14px) + {spacing.4})]",
  bottom: "[calc(var(--find-inset-bottom, 0px) + {spacing.4})]",
  zIndex: "popoverLayer",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "md",
  boxShadow: "pop",
  paddingBlock: "3",
  paddingInline: "4",
  boxSizing: "border-box",
  fontSize: "caption",
  color: "text",
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const findRowClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
});

const findInputClass = css({
  background: "bg",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  borderRadius: "sm",
  color: "text",
  fontSize: "caption",
  paddingBlock: "1.5",
  paddingInline: "3",
  outline: "[none]",
  minWidth: "[140px]",
  "&:focus": {
    borderColor: "accent",
  },
});

const findCountClass = css({
  color: "text.muted",
  fontSize: "caption",
  whiteSpace: "nowrap",
  paddingBlock: "0",
  paddingInline: "2",
});

export interface FindBarProps {
  panelId: string;
}

/** The bar renders its panel's find snapshot and sends commands; it owns no find state. */
export function FindBar({ panelId }: FindBarProps): ReactNode {
  const controller = findController(panelId);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const wrap = useUi((s) => s.wrap);
  const view = useUi((s) => s.view);
  const panelPath = useUi((s) => panelPlace(s, panelId).path);
  const surfacePath = useSyncExternalStore(
    subscribeFindSurfaces,
    () => getFindSurface(panelId)?.activePath() ?? null,
  );
  const canSearchWholeFile = useSyncExternalStore(
    subscribeFindSurfaces,
    () => getFindSurface(panelId)?.canSearchWholeFile?.() ?? true,
  );
  const path = surfacePath ?? panelPath;
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Focus, then select once the value is in the input (layout effect: after commit).
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [snapshot.focusSeq, snapshot.selectSeq]);

  // Bubble-phase Escape for standalone FindBar renders or when focus is outside
  // `[data-find-bar]`, yielding to floating overlays (`dismissStack` capture),
  // inline editors (`stopPropagation`), other typing fields, and diff-local
  // transient state (`lineSelection` / `noteForm` / `blamePanelOpen`).
  useDocumentShortcuts((event: KeyboardEvent): void => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || composing) {
      return;
    }
    const ui = useUi.getState();
    const activePid = activeFindPanelId(ui) ?? ui.panels.active;
    if (activePid !== panelId) return;
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (isTypingTarget(target) && !target?.closest("[data-find-bar]")) return;
    if (ui.lineSelection !== null || ui.noteForm !== null || ui.blamePanelOpen) return;
    event.preventDefault();
    controller.close();
  });

  // Insets, measured imperatively and coalesced to a frame: on open, on a wrap
  // or view change, and when the pane, the bar or the split strip resizes. A
  // layout effect, so the open padding exists before the pane's reveal (a
  // passive effect) centres the first match.
  useLayoutEffect(() => {
    const wrapper = barRef.current?.parentElement;
    const diffEl = wrapper?.querySelector<HTMLElement>("[data-diff-root], [data-find-root]");
    if (!wrapper || !diffEl) return undefined;
    let frame: number | null = null;
    let strip: HTMLElement | null = null;
    const observer = new ResizeObserver(() => queue());
    const measure = (): void => {
      frame = null;
      const found =
        view === "split" ? diffEl.querySelector<HTMLElement>("[data-split-strip]") : null;
      if (found !== strip) {
        if (strip) observer.unobserve(strip);
        strip = found;
        if (strip) observer.observe(strip);
      }
      const right = diffEl.offsetWidth - diffEl.clientWidth;
      const bottom = strip ? strip.offsetHeight : diffEl.offsetHeight - diffEl.clientHeight;
      wrapper.style.setProperty("--find-inset-right", `${right}px`);
      wrapper.style.setProperty("--find-inset-bottom", `${bottom}px`);
      const barHeight = barRef.current?.offsetHeight;
      if (barHeight) wrapper.style.setProperty("--find-bar-h", `${barHeight}px`);
      wrapper.style.setProperty("--find-pane-h", `${diffEl.clientHeight}px`);
    };
    function queue(): void {
      if (frame === null) frame = requestAnimationFrame(measure);
    }
    observer.observe(diffEl);
    if (barRef.current) observer.observe(barRef.current);
    const offStrip = onSplitStrip(queue);
    measure();
    return () => {
      observer.disconnect();
      offStrip();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [panelId, wrap, view]);

  const { draft, query, index, notLoaded, current, composing } = snapshot;

  const problem = query ? queryProblem(query) : null;
  const problemText = problem ? queryProblemText(problem, "Find") : null;

  const countText = (): string => {
    if (!query) return "";
    if (problemText !== null) return problemText.label;
    let base: string;
    if (index.capped) base = `${FIND_CAP}+`;
    else if (index.matches.length === 0) base = "No matches";
    else {
      const i = indexOfCurrent(index, current);
      base = i !== -1 ? `${i + 1} of ${index.matches.length}` : `${index.matches.length}`;
    }
    if (notLoaded > 0) base = `${base} · ${notLoaded} file${notLoaded === 1 ? "" : "s"} not loaded`;
    return base;
  };

  return (
    <div
      role="search"
      data-find-bar={panelId}
      aria-label={path ? `Find in ${path}` : "Find in pane"}
      className={findBarClass}
      ref={barRef}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing && !composing) {
          e.preventDefault();
          e.stopPropagation();
          controller.close();
        }
      }}
    >
      <div className={findRowClass}>
        <input
          {...NO_AUTOCORRECT}
          ref={inputRef}
          aria-label="Find in pane"
          placeholder="Find — /regex/ for a regex"
          aria-invalid={problem !== null}
          className={findInputClass}
          value={draft}
          onChange={(e) => controller.typed(e.target.value)}
          onCompositionStart={() => controller.compositionStart()}
          onCompositionEnd={(e) => controller.compositionEnd(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || composing) return;
            if (matchesShortcut(e, "findBar.prev")) {
              e.preventDefault();
              controller.prev();
            } else if (matchesShortcut(e, "findBar.next")) {
              e.preventDefault();
              controller.next();
            }
          }}
        />
        <span
          role="status"
          aria-live="polite"
          className={findCountClass}
          title={problemText?.sentence}
        >
          {countText()}
        </span>
        <Tooltip content={withShortcut("Previous match", "pr.findPrev")}>
          <IconButton
            variant="ghost"
            aria-label="Previous match"
            icon={<ChevronUp size={16} />}
            onClick={() => controller.prev()}
          />
        </Tooltip>
        <Tooltip content={withShortcut("Next match", "pr.findNext")}>
          <IconButton
            variant="ghost"
            aria-label="Next match"
            icon={<ChevronDown size={16} />}
            onClick={() => controller.next()}
          />
        </Tooltip>
        <IconButton
          variant="ghost"
          aria-label="Close find"
          icon={<X size={16} />}
          onClick={() => controller.close()}
        />
      </div>
      {query && canSearchWholeFile ? (
        <Button variant="quiet" size="sm" onClick={() => controller.searchWholeFile()}>
          Search whole file…
        </Button>
      ) : null}
    </div>
  );
}
