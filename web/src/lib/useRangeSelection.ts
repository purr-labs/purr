import { useCallback, useMemo, useState } from "react";

export interface RangeSelectionState {
  selectedKeys: ReadonlySet<string>;
  allVisibleSelected: boolean;
  someVisibleSelected: boolean;
  toggleSelect: (key: string, shiftKey: boolean) => void;
  toggleSelectAllVisible: () => void;
  clearSelection: () => void;
}

/**
 * Shared checkbox + Shift-range multi-select state for ordered lists (`SessionList`
 * and `PrBrowser`). `orderedKeys` defines the current visible display order for
 * Shift-range spans and "Select all visible"; `retainKeys` (defaults to
 * `orderedKeys`) prunes selections whose underlying item disappeared while
 * keeping selections inside temporarily collapsed groups intact.
 */
export const useRangeSelection = (
  orderedKeys: readonly string[],
  retainKeys?: ReadonlySet<string>,
): RangeSelectionState => {
  const [rawSelected, setRawSelected] = useState<Set<string>>(() => new Set());
  const [lastSelectedKey, setLastSelectedKey] = useState<string | null>(null);

  const validSet = useMemo(() => retainKeys ?? new Set(orderedKeys), [retainKeys, orderedKeys]);

  const selectedKeys = useMemo(() => {
    if (rawSelected.size === 0) return rawSelected;
    const filtered = new Set<string>();
    for (const key of rawSelected) {
      if (validSet.has(key)) filtered.add(key);
    }
    return filtered.size === rawSelected.size ? rawSelected : filtered;
  }, [rawSelected, validSet]);

  const toggleSelect = useCallback(
    (key: string, shiftKey: boolean): void => {
      setRawSelected((prev) => {
        const next = new Set(prev);
        if (shiftKey && lastSelectedKey) {
          const fromIdx = orderedKeys.indexOf(lastSelectedKey);
          const toIdx = orderedKeys.indexOf(key);
          if (fromIdx !== -1 && toIdx !== -1) {
            const start = Math.min(fromIdx, toIdx);
            const end = Math.max(fromIdx, toIdx);
            for (let i = start; i <= end; i++) {
              const candidate = orderedKeys[i];
              if (candidate) next.add(candidate);
            }
            return next;
          }
        }
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
      setLastSelectedKey(key);
    },
    [orderedKeys, lastSelectedKey],
  );

  const allVisibleSelected =
    orderedKeys.length > 0 && orderedKeys.every((key) => selectedKeys.has(key));
  const someVisibleSelected =
    orderedKeys.some((key) => selectedKeys.has(key)) && !allVisibleSelected;

  const toggleSelectAllVisible = useCallback((): void => {
    setRawSelected((prev) => {
      const next = new Set(prev);
      if (orderedKeys.length > 0 && orderedKeys.every((key) => next.has(key))) {
        for (const key of orderedKeys) next.delete(key);
      } else {
        for (const key of orderedKeys) next.add(key);
      }
      return next;
    });
  }, [orderedKeys]);

  const clearSelection = useCallback((): void => {
    setRawSelected(new Set());
    setLastSelectedKey(null);
  }, []);

  return {
    selectedKeys,
    allVisibleSelected,
    someVisibleSelected,
    toggleSelect,
    toggleSelectAllVisible,
    clearSelection,
  };
};
