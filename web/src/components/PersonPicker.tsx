// A plain-text typeahead over the repo's mentionable users, for the
// reviewer/assignee popovers' "Add…" row, built on Base UI Combobox.
//
// The candidate list is PORTALED to `document.body` (same reasoning as
// `useMentionAutocomplete`'s own popup, `MentionAutocomplete.tsx`) rather
// than rendered as an absolutely-positioned child of this component.

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { MentionableUser } from "@purr/api-types";
import { Combobox } from "@base-ui/react";

import { pushDismissible } from "../lib/dismissStack.ts";
import { dedupeMentionCandidates, filterMentionCandidates } from "../lib/mentions.ts";
import { TooltipPortalContext } from "../lib/tooltipNesting.ts";
import { placeTooltip, type TooltipPosition } from "../lib/useTooltip.ts";
import { cx } from "../lib/cx.ts";
import { Surface } from "../ui/Surface/Surface.tsx";
import { useMentionable } from "../queries.ts";
import styles from "./PersonPicker.module.css";
import { NO_AUTOCORRECT } from "../lib/noAutocorrect.ts";

export const PersonPicker = ({
  placeholder,
  exclude,
  onPick,
  pending,
}: {
  placeholder: string;
  /** Logins (any case) never offered — already a reviewer/assignee, etc. */
  exclude: ReadonlySet<string>;
  onPick: (login: string) => void;
  pending: boolean;
}): ReactNode => {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  const registerPortal = useContext(TooltipPortalContext);
  const portalUnregister = useRef<(() => void) | null>(null);
  const setListRef = useCallback(
    (node: HTMLUListElement | null): void => {
      listRef.current = node;
      portalUnregister.current?.();
      portalUnregister.current = node && registerPortal ? registerPortal(node) : null;
    },
    [registerPortal],
  );

  const pool = useMentionable("", open);
  const candidates = useMemo(() => {
    const deduped = dedupeMentionCandidates(pool.data?.users ?? []).filter(
      (user) => !exclude.has(user.login.toLowerCase()),
    );
    return filterMentionCandidates(deduped, query);
  }, [pool.data, query, exclude]);

  const [activeIndex, setActiveIndex] = useState(0);
  const activeIndexClamped = Math.min(activeIndex, Math.max(candidates.length - 1, 0));

  // The list stays open after a pick so several people can be added in a
  // row; the picked login drops out on its own once the caller's optimistic
  // patch lands in `exclude`.
  const pick = (user: MentionableUser): void => {
    setQuery("");
    setActiveIndex(0);
    onPick(user.login);
  };

  const listVisible = open && candidates.length > 0;
  useEffect(() => {
    if (!listVisible) return undefined;
    return pushDismissible(() => setOpen(false));
  }, [listVisible]);

  useLayoutEffect(() => {
    if (!listVisible) {
      setPosition(null);
      return;
    }
    const input = inputRef.current;
    const list = listRef.current;
    if (!input || !list) return;
    setPosition(placeTooltip(input.getBoundingClientRect(), list.getBoundingClientRect()));
  }, [listVisible, candidates.length]);

  useEffect(() => {
    if (!listVisible || typeof ResizeObserver === "undefined") return undefined;
    const input = inputRef.current;
    const list = listRef.current;
    if (!input || !list) return undefined;
    const remeasure = (): void => {
      const inputNode = inputRef.current;
      const listNode = listRef.current;
      if (!inputNode || !listNode) return;
      setPosition(
        placeTooltip(inputNode.getBoundingClientRect(), listNode.getBoundingClientRect()),
      );
    };
    const observer = new ResizeObserver(remeasure);
    observer.observe(input);
    observer.observe(list);
    return () => observer.disconnect();
  }, [listVisible]);

  useEffect(() => {
    if (!listVisible) return undefined;
    const onScroll = (event: Event): void => {
      if (
        listRef.current &&
        event.target instanceof Node &&
        listRef.current.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => window.removeEventListener("scroll", onScroll, true);
  }, [listVisible]);

  return (
    <Combobox.Root open={open} onOpenChange={setOpen} inline modal={false}>
      <div className={styles["person-picker"]}>
        <input
          {...NO_AUTOCORRECT}
          ref={inputRef}
          type="text"
          className={styles["person-picker-input"]}
          placeholder={placeholder}
          value={query}
          aria-busy={pending || undefined}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActiveIndex(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (candidates.length === 0) return;
              event.preventDefault();
              const delta = event.key === "ArrowDown" ? 1 : -1;
              setActiveIndex(
                (current) => (current + delta + candidates.length) % candidates.length,
              );
              return;
            }
            if (event.key === "Enter") {
              const chosen = candidates[activeIndexClamped];
              if (chosen) {
                event.preventDefault();
                pick(chosen);
              }
            }
          }}
          onBlur={() => setOpen(false)}
        />
        {listVisible &&
          createPortal(
            <Surface
              kind="listbox"
              tone="card"
              as="ul"
              ref={setListRef}
              className={styles["person-picker-list"]}
              role="listbox"
              aria-label={placeholder}
              style={{
                position: "fixed",
                top: position?.top ?? 0,
                left: position?.left ?? 0,
                width: inputRef.current?.getBoundingClientRect().width,
                visibility: position ? "visible" : "hidden",
              }}
            >
              {candidates.map((user, index) => (
                <li key={user.login} role="option" aria-selected={index === activeIndexClamped}>
                  <button
                    type="button"
                    className={cx(
                      styles["person-picker-option"],
                      index === activeIndexClamped && styles["active"],
                    )}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      pick(user);
                    }}
                  >
                    <span className={styles["person-picker-login"]}>@{user.login}</span>
                    {user.name && <span className={styles["person-picker-name"]}>{user.name}</span>}
                  </button>
                </li>
              ))}
            </Surface>,
            document.body,
          )}
      </div>
    </Combobox.Root>
  );
};
