import { useEffect, type ReactNode } from "react";

import {
  cycleContext,
  markAllInScope,
  moveCommit,
  moveFile,
  syncViewed,
  toggleReviewed,
  toggleView,
} from "./actions.ts";
import { CommitRail } from "./components/CommitRail.tsx";
import { ContentHead } from "./components/ContentHead.tsx";
import { DiffPane } from "./components/DiffPane.tsx";
import { Drawer } from "./components/Drawer.tsx";
import { FilePane } from "./components/FilePane.tsx";
import { Header } from "./components/Header.tsx";
import { Help } from "./components/Help.tsx";
import { Toast } from "./components/Toast.tsx";
import { buildHash, parseHash } from "./lib/hash.ts";
import { filesInScope, visibleFiles } from "./lib/files.ts";
import { useComments, useSession } from "./queries.ts";
import { isSide, toast, useUi } from "./store.ts";

/** Picks the file to open once the session has loaded, honoring the URL hash. */
const useBoot = (): void => {
  const session = useSession().data;
  const comments = useComments().data;
  const booted = useUi((state) => state.booted);
  useEffect(() => {
    if (booted || !session || !comments) return;
    const { scope, filter, hideReviewed } = useUi.getState();
    const requested = parseHash(location.hash).file;
    const files = visibleFiles(filesInScope(session, scope), filter, hideReviewed);
    const path =
      (requested && files.some((file) => file.path === requested) ? requested : null) ??
      files.find((file) => !file.reviewed)?.path ??
      files[0]?.path ??
      null;
    useUi.setState({ path, booted: true });
  }, [booted, session, comments]);
};

/** Keeps the location hash in step, so a view can be bookmarked or shared. */
const useHashSync = (): void => {
  const booted = useUi((state) => state.booted);
  const path = useUi((state) => state.path);
  const scope = useUi((state) => state.scope);
  const view = useUi((state) => state.view);
  useEffect(() => {
    if (!booted) return;
    const hash = buildHash(path, scope, view);
    if (hash !== location.hash.slice(1)) history.replaceState(null, "", hash ? `#${hash}` : " ");
  }, [booted, path, scope, view]);
};

const useKeyboard = (): void => {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = target ? ["INPUT", "TEXTAREA"].includes(target.tagName) : false;
      if (event.key === "Escape") {
        useUi.setState({ helpOpen: false, drawerOpen: false });
        if (typing) target?.blur();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        useUi.setState({ drawerOpen: true });
        return;
      }
      if (typing) return;

      const actions: Record<string, () => void | Promise<void>> = {
        j: () => moveFile(1),
        k: () => moveFile(-1),
        "]": () => moveCommit(1),
        "[": () => moveCommit(-1),
        r: toggleReviewed,
        a: markAllInScope,
        v: toggleView,
        s: syncViewed,
        x: cycleContext,
        "/": () => document.getElementById("file-filter")?.focus(),
        "?": () => useUi.setState((state) => ({ helpOpen: !state.helpOpen })),
        c: () => {
          const { focusLine } = useUi.getState();
          if (!focusLine) {
            toast("Click a line first");
            return;
          }
          const [side, line] = focusLine.split(":");
          if (!side || !isSide(side) || !line) return;
          useUi.setState({ composer: { side, line: Number(line) } });
        },
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      void action();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
};

export const App = (): ReactNode => {
  useBoot();
  useHashSync();
  useKeyboard();
  return (
    <>
      <Header />
      <main className="layout">
        <aside className="sidebar">
          <CommitRail />
          <FilePane />
        </aside>
        <section className="content">
          <ContentHead />
          <DiffPane />
        </section>
      </main>
      <Drawer />
      <Toast />
      <Help />
    </>
  );
};
