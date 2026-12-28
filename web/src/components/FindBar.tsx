import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { css } from "styled-system/css";
import { Button } from "@/ui";
import { useDocumentShortcuts } from "../lib/shortcuts.ts";
import { isTypingTarget } from "../lib/keyTarget.ts";
import { FindControls } from "./FindControls.tsx";
import { queryProblem } from "@purr/search-query";
import { FIND_CAP, indexOfCurrent } from "../lib/find.ts";
import { queryProblemText } from "../lib/searchSheet.ts";
import { isGoneKey, shownPath } from "../lib/gonePath.ts";
import { findController } from "../lib/findController.ts";
import { onSplitStrip } from "../lib/findGeometry.ts";
import {
  activeFindPanelId,
  getFindSurface,
  panelPlace,
  subscribeFindSurfaces,
} from "../lib/findSources.ts";
import { useUi } from "../store.ts";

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

const STEP_SHORTCUTS = { next: "pr.findNext", prev: "pr.findPrev" } as const;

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
      aria-label={path ? `Find in ${shownPath(path)}` : "Find in pane"}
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
      <FindControls
        inputRef={inputRef}
        input={{
          "aria-label": "Find in pane",
          "aria-invalid": problem !== null,
          value: draft,
          onChange: (e) => controller.typed(e.target.value),
          onCompositionStart: () => controller.compositionStart(),
          onCompositionEnd: (e) => controller.compositionEnd(e.currentTarget.value),
        }}
        composing={composing}
        count={countText()}
        countTitle={problemText?.sentence}
        stepShortcuts={STEP_SHORTCUTS}
        onNext={() => controller.next()}
        onPrev={() => controller.prev()}
        onClose={() => controller.close()}
      />
      {query && canSearchWholeFile && !(path !== null && isGoneKey(path)) ? (
        <Button variant="quiet" size="sm" onClick={() => controller.searchWholeFile()}>
          Search whole file…
        </Button>
      ) : null}
    </div>
  );
}
