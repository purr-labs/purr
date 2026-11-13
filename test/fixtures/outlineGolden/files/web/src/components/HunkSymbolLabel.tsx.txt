import {
  createContext,
  Fragment,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Menu } from "@base-ui/react";
import type {
  BlobOutline,
  DiffFile,
  DiffHunk,
  SessionPayload,
  Side,
  SymbolPath,
  SymbolPathSegment,
} from "@purr/api-types";
import { correspond, formatHunkSymbolName, hunkLabel, hunkLabelSegments } from "@purr/symbols";

import { focusAndFlash, selectFile } from "../actions.ts";
import { FULL_CONTEXT, isMarkdownFilename, isSvgFilename } from "../lib/diff.ts";
import { fileInScope } from "../lib/files.ts";
import { pushDismissible } from "../lib/dismissStack.ts";
import { prKey } from "../queries/keys.ts";
import { extractSessionContext, SessionContext } from "../queries/session.ts";
import { useFileSymbols } from "../queries/symbols.ts";
import { useUi } from "../store.ts";
import jb from "./JumpBar.module.css";
import searchStyles from "./SearchCrumbMenu.module.css";

/** Below this table width (px), ancestor segments fold into a `…` crumb menu (§1.4). */
export const NARROW_HUNK_LABEL_WIDTH_PX = 560;

export const isNarrowHunkWidth = (widthPx: number | null | undefined): boolean =>
  widthPx !== null && widthPx !== undefined && widthPx > 0 && widthPx < NARROW_HUNK_LABEL_WIDTH_PX;

const EMPTY_SYMBOL_PATHS: readonly SymbolPath[] = [];

export interface FileSymbolsContextValue {
  oldOutline: BlobOutline | null;
  newOutline: BlobOutline | null;
  loaded: boolean;
  narrow: boolean;
}

export const DEFAULT_FILE_SYMBOLS_CONTEXT: FileSymbolsContextValue = {
  oldOutline: null,
  newOutline: null,
  loaded: false,
  narrow: false,
};

export const FileSymbolsContext = createContext<FileSymbolsContextValue>(
  DEFAULT_FILE_SYMBOLS_CONTEXT,
);

export const jumpToSymbolAncestor = (path: string, side: Side, line: number): void => {
  useUi.setState({ contextOverride: FULL_CONTEXT });
  if (path !== "" && useUi.getState().path !== path) {
    selectFile(path);
  }
  focusAndFlash(side, line);
};

const matchesSideBlob = (
  outline: BlobOutline | null | undefined,
  expectedBlob: string | null | undefined,
): BlobOutline | null => {
  if (!outline) return null;
  if (expectedBlob && outline.blob && outline.blob !== expectedBlob) return null;
  return outline;
};

export const useDiffFileSymbols = (
  file: DiffFile | null | undefined,
  placeholder: boolean,
  narrow: boolean,
  sessionProp?: SessionPayload,
): FileSymbolsContextValue => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const session = sessionProp ?? (isMatch ? ctxSession : undefined);

  const path = file?.displayPath ?? file?.path ?? file?.oldPath ?? "";
  const unsupportedFile = path !== "" && (isMarkdownFilename(path) || isSvgFilename(path));
  const generated =
    session && path !== "" ? Boolean(fileInScope(session, scope, path)?.generated) : false;

  const query = useFileSymbols(path !== "" && !unsupportedFile ? path : null, {
    enabled: Boolean(file && path !== "" && !unsupportedFile && !generated && !placeholder),
    snapshotId: session ? (session.snapshotId ?? "unbound") : undefined,
  });

  const data = query.data;
  const oldOutline = !placeholder ? matchesSideBlob(data?.oldOutline, file?.oldBlob) : null;
  const newOutline = !placeholder ? matchesSideBlob(data?.newOutline, file?.newBlob) : null;
  const loaded = !placeholder && data !== undefined && (oldOutline !== null || newOutline !== null);

  const targetKey = `${scope}\0${path}\0${file?.oldBlob ?? ""}\0${file?.newBlob ?? ""}`;
  const current = useMemo(
    () => ({ targetKey, oldOutline, newOutline, loaded }),
    [targetKey, oldOutline, newOutline, loaded],
  );
  const deferred = useDeferredValue(current);
  const settled = deferred.targetKey === targetKey ? deferred : current;

  return useMemo(() => {
    if (settled.loaded) {
      correspond(settled.oldOutline, settled.newOutline);
    }
    return {
      oldOutline: settled.oldOutline,
      newOutline: settled.newOutline,
      loaded: settled.loaded,
      narrow,
    };
  }, [settled.oldOutline, settled.newOutline, settled.loaded, narrow]);
};

const HunkAncestorsCrumbMenu = ({
  ancestors,
  path,
}: {
  ancestors: readonly SymbolPathSegment[];
  path: string;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    return pushDismissible(() => {
      setOpen(false);
      triggerRef.current?.focus();
    });
  }, [open]);

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        ref={triggerRef}
        className="btn btn-quiet hunk-symbol-fold-btn"
        aria-label="Enclosing symbols"
        onClick={(event) => {
          event.stopPropagation();
        }}
      >
        …
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          className={searchStyles["search-menu-layer"]}
        >
          <Menu.Popup
            className={jb["jb-menu"]}
            onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
              if (event.key === "Tab") {
                event.preventDefault();
                setOpen(false);
                triggerRef.current?.focus();
              }
            }}
          >
            <div className={jb["jb-menu-lbl"]}>Inside</div>
            {ancestors.map((anc, index) => (
              <Menu.Item
                key={`${anc.side}:${anc.startLine}:${anc.kind}:${anc.name}:${index}`}
                className={jb["jb-menu-item"]}
                onClick={() => {
                  setOpen(false);
                  jumpToSymbolAncestor(path, anc.side, anc.startLine);
                }}
              >
                <span className="content-path">{formatHunkSymbolName(anc)}</span>
                <span className={jb["jb-menu-count"]}>{`:${anc.startLine}`}</span>
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
};

export const HunkHeaderContent = ({
  hunk,
  path = "",
  hideHeaderText,
}: {
  hunk: DiffHunk;
  path?: string;
  hideHeaderText?: boolean;
}): ReactNode => {
  if (hideHeaderText) return null;
  return <HunkHeaderVisibleContent hunk={hunk} path={path} />;
};

const HunkHeaderVisibleContent = ({
  hunk,
  path = "",
}: {
  hunk: DiffHunk;
  path?: string;
}): ReactNode => {
  const { oldOutline, newOutline, loaded, narrow } = useContext(FileSymbolsContext);

  const labelPaths = useMemo(
    () => (loaded ? hunkLabel(oldOutline, newOutline, hunk.lines) : EMPTY_SYMBOL_PATHS),
    [loaded, oldOutline, newOutline, hunk],
  );

  const segments = useMemo(() => hunkLabelSegments(labelPaths), [labelPaths]);

  if (!loaded || segments.leaves.length === 0) {
    return (
      <span className="hunk-head-text">{`@@ -${hunk.oldStart} +${hunk.newStart} @@ ${hunk.header}`}</span>
    );
  }

  return (
    <span className="hunk-head-text">
      {`@@ -${hunk.oldStart} +${hunk.newStart} @@ `}
      <span className="hunk-symbol-label" data-testid="hunk-symbol-label">
        {segments.ancestors.length > 0 &&
          (narrow ? (
            <>
              <HunkAncestorsCrumbMenu ancestors={segments.ancestors} path={path} />
              <span className="hunk-symbol-sep" aria-hidden="true">
                {" › "}
              </span>
            </>
          ) : (
            segments.ancestors.map((anc, index) => (
              <Fragment key={`${anc.side}:${anc.startLine}:${anc.kind}:${anc.name}:${index}`}>
                <span
                  className={anc.side === "LEFT" ? "hunk-symbol-seg muted" : "hunk-symbol-seg"}
                  data-symbol-side={anc.side}
                  data-symbol-kind={anc.kind}
                  data-symbol-line={anc.startLine}
                >
                  {formatHunkSymbolName(anc)}
                </span>
                <span className="hunk-symbol-sep" aria-hidden="true">
                  {" › "}
                </span>
              </Fragment>
            ))
          ))}
        {segments.leaves.map((leaf, index) => (
          <Fragment key={`${leaf.side}:${leaf.startLine}:${leaf.kind}:${leaf.name}:${index}`}>
            {index > 0 && <span className="hunk-symbol-comma">{", "}</span>}
            <span
              className={leaf.side === "LEFT" ? "hunk-symbol-seg muted" : "hunk-symbol-seg"}
              data-symbol-side={leaf.side}
              data-symbol-kind={leaf.kind}
              data-symbol-line={leaf.startLine}
            >
              {formatHunkSymbolName(leaf)}
            </span>
          </Fragment>
        ))}
        {segments.hiddenCount > 0 && (
          <span className="hunk-symbol-more">{`, +${segments.hiddenCount} more`}</span>
        )}
      </span>
    </span>
  );
};
