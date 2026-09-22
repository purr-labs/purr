import {
  useCallback,
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import type { PrRefPayload } from "@purr/api-types";
import type { TabGroup } from "./tabGroups.ts";
import { prRefKey } from "./prRef.ts";
import {
  autoscrollDirection,
  AUTOSCROLL_INTERVAL_MS,
  AUTOSCROLL_STEP_PX,
  DRAG_THRESHOLD_PX,
} from "./tabReorder.ts";
import { addTabsToGroup, moveGroupTo, moveTabs } from "../store.ts";

export interface UseListDragOptions {
  containerRef: RefObject<HTMLElement | null>;
  groups: readonly TabGroup[];
  tabs: readonly PrRefPayload[];
  dropBeforeClass: string;
  dropAfterClass: string;
  draggingClass: string;
  onAnnounceMove?: (draggedKey: string, toDisplayIndex: number, total: number) => void;
  onRestoreFocus?: (key: string, isGroup: boolean) => void;
}

interface VisualItem {
  el: HTMLElement;
  key: string;
  kind: "header" | "row";
  groupId?: string;
  groupKey: string;
  groupKind: "custom" | "stack" | "singleton";
  top: number;
  bottom: number;
}

interface ActiveDrag {
  pointerId: number;
  startY: number;
  draggedEls: HTMLElement[];
  draggedKeys: readonly string[];
  draggedKey: string;
  isGroup: boolean;
  group: TabGroup;
  candidates: VisualItem[];
  fromIndex: number;
  targetIndex: number;
  currentAnchorEl: HTMLElement | null;
  currentSide: "before" | "after" | null;
  dragging: boolean;
}

const toGroupKind = (val: string | undefined): "custom" | "stack" | "singleton" => {
  if (val === "custom" || val === "stack") return val;
  return "singleton";
};

export const useListDrag = ({
  containerRef,
  groups,
  tabs,
  dropBeforeClass,
  dropAfterClass,
  draggingClass,
  onAnnounceMove,
  onRestoreFocus,
}: UseListDragOptions) => {
  const activeDragRef = useRef<ActiveDrag | null>(null);
  const suppressedClicksRef = useRef<Set<string>>(new Set());
  const teardownRef = useRef<(() => void) | null>(null);

  const isClickSuppressed = useCallback((key: string): boolean => {
    return suppressedClicksRef.current.delete(key);
  }, []);

  const cleanupDrag = useCallback(
    (drag: ActiveDrag) => {
      if (drag.currentAnchorEl) {
        drag.currentAnchorEl.classList.remove(dropBeforeClass, dropAfterClass);
      }
      for (const el of drag.draggedEls) {
        el.classList.remove(draggingClass);
        el.style.transform = "";
      }

      const container = containerRef.current;
      if (container) {
        try {
          if (container.hasPointerCapture?.(drag.pointerId)) {
            container.releasePointerCapture?.(drag.pointerId);
          }
        } catch {
          // ignore
        }
      }
      activeDragRef.current = null;
    },
    [containerRef, dropBeforeClass, dropAfterClass, draggingClass],
  );

  useEffect(() => {
    return () => {
      teardownRef.current?.();
      if (activeDragRef.current) {
        cleanupDrag(activeDragRef.current);
      }
    };
  }, [cleanupDrag]);

  const startDrag = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      options: {
        draggedKey: string;
        isGroup: boolean;
        group: TabGroup;
      },
    ) => {
      if (activeDragRef.current) return;
      if (event.button !== 0) return;

      const container = containerRef.current;
      if (!container) return;

      const { draggedKey, isGroup, group } = options;

      let draggedKeys: readonly string[];
      if (isGroup) {
        draggedKeys = group.tabs.map(prRefKey);
      } else {
        const owningGroup = groups.find((g) => g.tabs.some((t) => prRefKey(t) === draggedKey));
        if (owningGroup?.kind === "stack" && owningGroup.tabs.length > 1) {
          draggedKeys = owningGroup.tabs.map(prRefKey);
        } else {
          draggedKeys = [draggedKey];
        }
      }

      if (draggedKeys.length === 0) return;

      // Find all DOM elements representing the dragged item / group
      const draggedEls: HTMLElement[] = [];
      const draggedEl = event.currentTarget;
      if (isGroup) {
        draggedEls.push(draggedEl);
        for (const k of draggedKeys) {
          const el = container.querySelector<HTMLElement>(`[data-drag-item="${k}"]`);
          if (el && !draggedEls.includes(el)) draggedEls.push(el);
        }
      } else {
        for (const k of draggedKeys) {
          const el = container.querySelector<HTMLElement>(`[data-drag-item="${k}"]`);
          if (el && !draggedEls.includes(el)) draggedEls.push(el);
        }
        if (draggedEls.length === 0) {
          draggedEls.push(draggedEl);
        }
      }

      // Query all visual items in container
      const allEls = Array.from(container.querySelectorAll<HTMLElement>("[data-drag-item]"));
      const visualItems: VisualItem[] = allEls.map((el) => {
        let rect = el.getBoundingClientRect();
        if (rect.height === 0 && rect.width === 0) {
          const child = el.querySelector<HTMLElement>("[data-session-list-row], button");
          if (child) {
            const childRect = child.getBoundingClientRect();
            if (childRect.height > 0 || childRect.width > 0) rect = childRect;
          }
        }
        const kind = el.dataset.dragKind === "header" ? ("header" as const) : ("row" as const);
        const groupKind = toGroupKind(el.dataset.dragGroupKind);
        return {
          el,
          key: el.dataset.dragItem!,
          kind,
          groupId: el.dataset.dragGroupId,
          groupKey: el.dataset.dragGroup ?? "",
          groupKind,
          top: rect.top,
          bottom: rect.bottom,
        };
      });

      // Filter candidates for drop target:
      // If dragging a group, only headers or singleton rows can be target.
      // Ignore items whose geometry is 0 if non-zero geometry items exist.
      const hasNonZero = visualItems.some((item) => item.bottom > item.top);
      const candidates = visualItems.filter((item) => {
        if (hasNonZero && item.bottom <= item.top) return false;
        if (isGroup) {
          return item.kind === "header" || item.groupKind === "singleton";
        }
        return true;
      });

      const targetLookKey = isGroup ? (group.id ?? group.key) : draggedKey;
      let fromIndex = candidates.findIndex((item) => item.key === targetLookKey);
      if (fromIndex === -1) fromIndex = 0;

      const activeDrag: ActiveDrag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        draggedEls,
        draggedKeys,
        draggedKey,
        isGroup,
        group,
        candidates,
        fromIndex,
        targetIndex: fromIndex,
        currentAnchorEl: null,
        currentSide: null,
        dragging: false,
      };

      activeDragRef.current = activeDrag;

      let rafId: number | null = null;
      let autoscrollTimer: ReturnType<typeof setInterval> | null = null;

      const stopAutoscroll = () => {
        if (autoscrollTimer) {
          clearInterval(autoscrollTimer);
          autoscrollTimer = null;
        }
      };

      const teardown = () => {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        if (rafId) cancelAnimationFrame(rafId);
        stopAutoscroll();
        teardownRef.current = null;
      };
      teardownRef.current = teardown;

      const onPointerMove = (moveEv: PointerEvent): void => {
        const drag = activeDragRef.current;
        if (!drag || moveEv.pointerId !== drag.pointerId) return;

        const dy = moveEv.clientY - drag.startY;
        const isDrag = drag.dragging || Math.abs(dy) >= DRAG_THRESHOLD_PX;

        if (isDrag) {
          if (!drag.dragging) {
            drag.dragging = true;
            for (const el of drag.draggedEls) {
              el.classList.add(draggingClass);
            }
            try {
              container.setPointerCapture?.(moveEv.pointerId);
            } catch {
              // ignore
            }
          }

          if (rafId) cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(() => {
            for (const el of drag.draggedEls) {
              el.style.transform = `translateY(${dy}px)`;
            }
          });

          // Handle autoscroll
          const containerRect = container.getBoundingClientRect();
          const dir = autoscrollDirection(
            moveEv.clientY,
            { top: containerRect.top, bottom: containerRect.bottom },
            "y",
          );
          if (dir !== 0) {
            if (!autoscrollTimer) {
              autoscrollTimer = setInterval(() => {
                container.scrollTop += dir * AUTOSCROLL_STEP_PX;
              }, AUTOSCROLL_INTERVAL_MS);
            }
          } else {
            stopAutoscroll();
          }

          // Find targetIndex in candidates
          const items = drag.candidates;
          let targetIndex = drag.fromIndex;
          if (items.length > 0) {
            if (moveEv.clientY < items[0]!.top) {
              targetIndex = 0;
            } else if (moveEv.clientY > items[items.length - 1]!.bottom) {
              targetIndex = items.length - 1;
            } else {
              for (let i = 0; i < items.length; i++) {
                const item = items[i]!;
                if (moveEv.clientY >= item.top && moveEv.clientY <= item.bottom) {
                  targetIndex = i;
                  break;
                }
              }
            }
          }

          drag.targetIndex = targetIndex;

          if (targetIndex === drag.fromIndex) {
            if (drag.currentAnchorEl) {
              drag.currentAnchorEl.classList.remove(dropBeforeClass, dropAfterClass);
              drag.currentAnchorEl = null;
              drag.currentSide = null;
            }
          } else {
            const side: "before" | "after" = targetIndex > drag.fromIndex ? "after" : "before";
            const targetItem = items[targetIndex]!;
            const anchorEl = targetItem.el;

            if (drag.currentAnchorEl !== anchorEl || drag.currentSide !== side) {
              if (drag.currentAnchorEl) {
                drag.currentAnchorEl.classList.remove(dropBeforeClass, dropAfterClass);
              }
              anchorEl.classList.add(side === "before" ? dropBeforeClass : dropAfterClass);
              drag.currentAnchorEl = anchorEl;
              drag.currentSide = side;
            }
          }
        }
      };

      const onPointerUp = (upEv: PointerEvent): void => {
        const drag = activeDragRef.current;
        if (!drag || upEv.pointerId !== drag.pointerId) return;

        teardown();

        const wasDragging = drag.dragging;
        const fromIdx = drag.fromIndex;
        const targetIdx = drag.targetIndex;
        const targetItem = drag.candidates[targetIdx];
        const side = drag.currentSide;

        cleanupDrag(drag);

        if (wasDragging) {
          for (const k of drag.draggedKeys) {
            suppressedClicksRef.current.add(k);
          }
          if (drag.isGroup) {
            suppressedClicksRef.current.add(drag.draggedKey);
          }
        }

        if (wasDragging && targetIdx !== fromIdx && targetItem && side) {
          const placement = side;

          if (drag.isGroup) {
            moveGroupTo(drag.group.key, targetItem.groupKey || targetItem.key, placement);
            onRestoreFocus?.(drag.draggedKey, true);
          } else {
            // Dragged an individual row
            if (targetItem.kind === "header" && targetItem.groupId && placement === "after") {
              addTabsToGroup(targetItem.groupId, drag.draggedKeys);
            } else if (targetItem.kind === "row") {
              if (targetItem.groupId) {
                addTabsToGroup(targetItem.groupId, drag.draggedKeys);
              }
              const remaining = tabs.filter((t) => !drag.draggedKeys.includes(prRefKey(t)));
              const targetTabIdx = remaining.findIndex((t) => prRefKey(t) === targetItem.key);
              if (targetTabIdx !== -1) {
                const insertIdx = placement === "after" ? targetTabIdx + 1 : targetTabIdx;
                moveTabs(drag.draggedKeys, insertIdx);
              }
            } else {
              // Header with placement === "before" or non-custom header
              const targetGroup = groups.find((g) => g.key === targetItem.key);
              const refTab = targetGroup?.tabs[0];
              const remaining = tabs.filter((t) => !drag.draggedKeys.includes(prRefKey(t)));
              const targetTabIdx = refTab
                ? remaining.findIndex((t) => prRefKey(t) === prRefKey(refTab))
                : 0;
              const insertIdx = placement === "after" ? targetTabIdx + 1 : targetTabIdx;
              moveTabs(drag.draggedKeys, insertIdx);
            }
            onAnnounceMove?.(drag.draggedKey, targetIdx, drag.candidates.length);
            onRestoreFocus?.(drag.draggedKey, false);
          }
        }
      };

      const onPointerCancel = (cancelEv: PointerEvent): void => {
        const drag = activeDragRef.current;
        if (!drag || cancelEv.pointerId !== drag.pointerId) return;

        teardown();
        cleanupDrag(drag);
      };

      const onKeyDown = (keyEv: KeyboardEvent): void => {
        if (keyEv.key === "Escape") {
          keyEv.stopPropagation();
          const drag = activeDragRef.current;
          if (drag) {
            teardown();
            cleanupDrag(drag);
          }
        }
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
    [
      containerRef,
      groups,
      tabs,
      dropBeforeClass,
      dropAfterClass,
      draggingClass,
      cleanupDrag,
      onAnnounceMove,
      onRestoreFocus,
    ],
  );

  return { startDrag, isClickSuppressed };
};
