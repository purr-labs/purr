import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CaseSensitive, CircleAlert, Regex, WholeWord, X, type LucideIcon } from "lucide-react";
import { MAX_PATH_FILTER_LENGTH } from "@purr/search-query";
import { css } from "styled-system/css";
import { Button, TextInput, Toggle } from "@/ui";

import { selectSearchToggles } from "../lib/searchTabs.ts";
import type { SearchToggles } from "../lib/uiState.ts";
import { setSearchToggles, useUi } from "../store.ts";
import { Tooltip } from "./Tooltip.tsx";

/** Over the end of the search input, which keeps this room free. */
const togglesClass = css({
  position: "absolute",
  insetBlock: "[0]",
  insetInlineEnd: "2",
  display: "flex",
  alignItems: "center",
  gap: "1",
});

const TOGGLES: readonly { name: keyof SearchToggles; label: string; Icon: LucideIcon }[] = [
  { name: "matchCase", label: "Match case", Icon: CaseSensitive },
  { name: "wholeWord", label: "Whole word", Icon: WholeWord },
  { name: "regex", label: "Regular expression", Icon: Regex },
];

/** Match case, whole word and regex, inside the search input. */
export const SearchOptionToggles = (): ReactNode => {
  const toggles = useUi(selectSearchToggles);
  return (
    <div role="group" aria-label="Search options" className={togglesClass}>
      {TOGGLES.map(({ name, label, Icon }) => (
        <Tooltip key={name} layer="popover" content={label}>
          <Toggle
            size="icon"
            variant="ghost"
            aria-label={label}
            tabIndex={0}
            pressed={toggles[name]}
            onPressedChange={(on) => setSearchToggles({ [name]: on })}
            // The input keeps the focus, and with it the arrow keys and Enter.
            onMouseDown={(event) => event.preventDefault()}
          >
            <Icon size={14} aria-hidden="true" />
          </Toggle>
        </Tooltip>
      ))}
    </div>
  );
};

/** A row of its own under the other controls; its fields stack where they don't fit side by side. */
const fieldsClass = css({
  display: "flex",
  flexWrap: "wrap",
  columnGap: "4",
  rowGap: "2",
  flex: "[1 1 100%]",
  minWidth: "[0]",
});

const fieldClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "[1 1 240px]",
  minWidth: "[0]",
});

const fieldLabelClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "[1]",
  minWidth: "[0]",
  fontSize: "caption",
  color: "text.muted",
});

const invalidIconClass = css({ flex: "none", color: "red" });

const fieldNameClass = css({ flex: "none", width: "[48px]" });

export interface SearchFileFiltersProps {
  include: string;
  exclude: string;
  /** The field whose pattern can't be read, when one can't. */
  invalid: "include" | "exclude" | null;
  /** The id of the element that says why. */
  reasonId: string;
  onType: (change: { include: string } | { exclude: string }) => void;
  /** Enter in a field: search now, without waiting for typing to pause. */
  onSubmit: () => void;
  onAllFiles: () => void;
}

/**
 * Files…, and the files to include and exclude, as comma-separated patterns. The fields show once
 * asked for, and whenever either has text, so that a filter is never hidden.
 */
export const SearchFileFilters = ({
  include,
  exclude,
  invalid,
  reasonId,
  onType,
  onSubmit,
  onAllFiles,
}: SearchFileFiltersProps): ReactNode => {
  const [open, setOpen] = useState(false);
  const includeRef = useRef<HTMLInputElement | null>(null);
  const fieldsId = useId();
  const filtered = include !== "" || exclude !== "";
  const shown = open || filtered;

  const field = (name: "include" | "exclude", label: string, placeholder: string): ReactNode => (
    <label className={fieldLabelClass}>
      <span className={fieldNameClass}>{label}</span>
      <TextInput
        size="sm"
        fullWidth
        noAutocorrect
        aria-label={`Files to ${name}`}
        aria-invalid={invalid === name}
        aria-describedby={invalid === name ? reasonId : undefined}
        placeholder={placeholder}
        maxLength={MAX_PATH_FILTER_LENGTH}
        value={name === "include" ? include : exclude}
        onChange={(event) => {
          // Emptying a field must not take it away from the reader.
          setOpen(true);
          const { value } = event.target;
          onType(name === "include" ? { include: value } : { exclude: value });
        }}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          const { metaKey, ctrlKey, altKey, shiftKey } = event;
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          if (metaKey || ctrlKey || altKey || shiftKey) return;
          event.preventDefault();
          onSubmit();
        }}
        {...(name === "include" ? { ref: includeRef, autoFocus: open } : {})}
      />
      {invalid === name && (
        <CircleAlert size={14} aria-hidden="true" className={invalidIconClass} />
      )}
    </label>
  );

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        tabIndex={0}
        aria-expanded={shown}
        aria-controls={shown ? fieldsId : undefined}
        onClick={() => {
          if (filtered) includeRef.current?.focus();
          else setOpen(!open);
        }}
      >
        Files…
      </Button>
      {shown && (
        <div id={fieldsId} className={fieldsClass}>
          <div className={fieldClass}>
            {field("include", "Include", "*.ts, src/")}
            {include !== "" && (
              <Button
                variant="ghost"
                size="sm"
                tabIndex={0}
                onClick={() => {
                  setOpen(exclude !== "");
                  onAllFiles();
                }}
              >
                <X size={12} aria-hidden="true" />
                All files
              </Button>
            )}
          </div>
          <div className={fieldClass}>{field("exclude", "Exclude", "*.test.ts, dist")}</div>
        </div>
      )}
    </>
  );
};
