import type {
  CommentsPayload,
  DiffFile,
  DiffLine,
  Draft,
  DraftsResult,
  FileStatus,
  FileView,
  ReviewComment,
  ReviewedResult,
  SessionPayload,
  Side,
  SubmitResult,
  SyncViewedResult,
} from "@purr/api-types";

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("graphql", graphql);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("markdown", markdownLang);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

/* --------------------------------------------------------------- API shapes */

type SessionFile = FileView;
type Session = SessionPayload;
type SyncResult = SyncViewedResult;

type PublishedComment = ReviewComment & { isDraft?: false };
type DraftComment = Draft & { isDraft: true };
type DisplayComment = PublishedComment | DraftComment;

/* ---------------------------------------------------------------- helpers */

const api = async <T = unknown>(path: string, options?: RequestInit): Promise<T> => {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { "content-type": "application/json" } : undefined,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || payload.error || "request failed");
  return payload;
};

const post = <T = unknown>(path: string, body?: unknown): Promise<T> =>
  api<T>(path, { method: "POST", body: JSON.stringify(body ?? {}) });

function el(id: string): HTMLElement;
function el<T extends HTMLElement>(id: string, ctor: new (...args: never[]) => T): T;
function el<T extends HTMLElement>(
  id: string,
  ctor?: new (...args: never[]) => T,
): HTMLElement | T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  if (ctor && !(node instanceof ctor)) {
    throw new Error(`element #${id} is not a ${ctor.name}`);
  }
  return node;
}

/** Finds a descendant matching `selector`, validating it is an HTMLElement. */
const requireEl = (root: ParentNode, selector: string): HTMLElement => {
  const node = root.querySelector(selector);
  if (!(node instanceof HTMLElement)) throw new Error(`missing element ${selector}`);
  return node;
};

interface State {
  session: Session | null;
  scope: string; // 'overview', 'head', or a commit oid
  path: string | null;
  view: "unified" | "split";
  filter: string;
  hideReviewed: boolean;
  diff: DiffFile[] | null;
  comments: CommentsPayload;
  focusLine: string | null;
  context: number;
}

const isViewMode = (value: string): value is "unified" | "split" =>
  value === "unified" || value === "split";

const initialView = (): "unified" | "split" => {
  const saved = localStorage.getItem("purr.view");
  return saved && isViewMode(saved) ? saved : "unified";
};

const isSide = (value: string): value is Side => value === "LEFT" || value === "RIGHT";

const state: State = {
  session: null,
  scope: "head", // 'head' or a commit oid
  path: null,
  view: initialView(),
  filter: "",
  hideReviewed: false,
  diff: null,
  comments: { review: [], issue: [] },
  focusLine: null,
  context: 3,
};

const CONTEXT_STEPS = [3, 12, 100000];

const contextLabel = () => (state.context >= 100000 ? "full file" : `${state.context} lines`);

/* ---------------------------------------------------------------- helpers */

const LANGUAGES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  json: "json",
  css: "css",
  scss: "scss",
  html: "xml",
  xml: "xml",
  md: "markdown",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  sh: "bash",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  graphql: "graphql",
  toml: "ini",
};

const languageFor = (path: string | null): string | null =>
  LANGUAGES[path?.split(".").pop()?.toLowerCase() ?? ""] ?? null;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char] ?? char);

const highlight = (text: string, language: string | null): string => {
  if (!language) return escapeHtml(text);
  try {
    return hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
};

/**
 * Just enough markdown for PR bodies and comments. Input is escaped first, so
 * the replacements below can never introduce live markup.
 */
const markdown = (text: string | null | undefined): string => {
  const blocks: string[] = [];
  const stashed = escapeHtml(text ?? "").replace(/```([\s\S]*?)```/g, (_match, code) => {
    blocks.push(code.replace(/^\w*\n/, ""));
    // NUL cannot survive escapeHtml on real input, so it is a safe placeholder.
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = stashed
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/^###### (.*)$/gm, "<h6>$1</h6>")
    .replace(/^##### (.*)$/gm, "<h5>$1</h5>")
    .replace(/^#### (.*)$/gm, "<h4>$1</h4>")
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, "$1<em>$2</em>")
    .replace(/^\s*[-*] (.*)$/gm, "<li>$1</li>")
    .replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, "<ul>$1</ul>")
    .replace(
      /\[([^\]]+)\]\((https?:[^)\s]+)\)/g,
      '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
    )
    .replace(
      /(^|[\s(])(https?:\/\/[^\s)<]+)/g,
      '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>',
    );
  return (
    inline
      .replace(
        // oxlint-disable-next-line no-control-regex -- NUL is the intentional placeholder stashed above.
        /\u0000(\d+)\u0000/g,
        (_match, index) => `<pre><code>${blocks[Number(index)]}</code></pre>`,
      )
      .replace(/\n{2,}/g, "<br><br>")
      .replace(/\n/g, "<br>")
      // Block tags bring their own spacing; a <br> hugging one just adds a gap.
      .replace(/(<br>\s*)+(?=<(?:h[1-6]|ul|li|pre)\b)/g, "")
      .replace(/(?<=<\/(?:h[1-6]|ul|li|pre)>)(\s*<br>)+/g, "")
  );
};

const toast = ((message: string) => {
  const node = el("toast");
  node.textContent = message;
  node.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 2600);
}) as ((message: string) => void) & { timer?: ReturnType<typeof setTimeout> };

const statusLetter: Record<FileStatus, string> = {
  added: "A",
  removed: "D",
  renamed: "R",
  modified: "M",
  copied: "C",
};

/* ------------------------------------------------------------ data access */

const currentCommit = (): string | undefined => (state.scope === "head" ? undefined : state.scope);

const filesInScope = (): SessionFile[] => {
  if (state.scope === "overview") return [];
  if (state.scope === "head") return state.session!.headFiles;
  return state.session!.commits.find((commit) => commit.oid === state.scope)?.files ?? [];
};

const commentCount = (path: string): number =>
  state.comments.review.filter((comment) => comment.path === path).length +
  state.session!.drafts.filter((draft) => draft.path === path).length;

const visibleFiles = (): SessionFile[] =>
  filesInScope().filter((file) => {
    if (state.hideReviewed && file.reviewed) return false;
    if (!state.filter) return true;
    return file.path.toLowerCase().includes(state.filter.toLowerCase());
  });

const fileEntry = (path: string | null): SessionFile | null =>
  filesInScope().find((file) => file.path === path) ?? null;

/* --------------------------------------------------------------- renderers */

const renderHeader = () => {
  const { pr, summary } = state.session!;
  el("pr-number").textContent = `#${pr.number}`;
  el("pr-heading").textContent = pr.title;
  el("pr-meta").innerHTML = [
    `<span>${pr.author ?? "unknown"}</span>`,
    `<span class="chip">${pr.headRefName} → ${pr.baseRefName}</span>`,
    `<span class="churn"><span class="plus">+${pr.additions}</span> <span class="minus">−${pr.deletions}</span></span>`,
    pr.isDraft ? '<span class="chip">draft</span>' : "",
    pr.reviewDecision ? `<span class="chip">${pr.reviewDecision.toLowerCase()}</span>` : "",
    `<a class="chip" href="${pr.url}" target="_blank" rel="noreferrer">open on GitHub</a>`,
  ].join("");
  const percent = summary.total ? (summary.reviewed / summary.total) * 100 : 0;
  el("progress-fill").style.width = `${percent}%`;
  el("progress-label").textContent = `${summary.reviewed} / ${summary.total}`;
  const count = state.session!.drafts.length;
  el("draft-count").textContent = String(count);
  el("draft-count").classList.toggle("hidden", count === 0);
};

const renderCommitRail = () => {
  const { commits, summary } = state.session!;
  const rows = [
    `<div class="commit ${state.scope === "overview" ? "active" : ""}" data-scope="overview">
       <span class="commit-subject"><strong>Conversation</strong></span>
       <span class="commit-badge">${state.comments.issue.length}</span>
       <span class="commit-sub">description and PR comments</span>
     </div>`,
    `<div class="commit ${state.scope === "head" ? "active" : ""}" data-scope="head">
       <span class="commit-subject"><strong>All changes</strong></span>
       <span class="commit-badge ${summary.reviewed === summary.total && summary.total ? "done" : ""}">
         ${summary.reviewed}/${summary.total}
       </span>
       <span class="commit-sub">cumulative diff at head</span>
     </div>`,
    ...commits.map((commit, index) => {
      const done = commit.reviewedCount === commit.files.length && commit.files.length > 0;
      return `<div class="commit ${state.scope === commit.oid ? "active" : ""}" data-scope="${commit.oid}">
        <span class="commit-subject">${escapeHtml(commit.subject)}</span>
        <span class="commit-badge ${done ? "done" : ""}">${commit.reviewedCount}/${commit.files.length}</span>
        <span class="commit-sub">${index + 1}. ${commit.short} · ${escapeHtml(commit.author)}</span>
      </div>`;
    }),
  ];
  el("commit-rail").innerHTML = rows.join("");
};

const directoryOf = (path: string): string => {
  const parts = path.split("/");
  return parts.length > 1 ? parts.slice(0, -1).join("/") : "";
};

const renderFileList = () => {
  const files = visibleFiles();
  let lastDir: string | null = null;
  const rows = files.flatMap((file) => {
    const dir = directoryOf(file.path);
    const header =
      dir === lastDir ? [] : [`<li class="dir-label" title="${dir}">${dir || "/"}</li>`];
    lastDir = dir;
    const name = file.path.split("/").pop();
    const comments = commentCount(file.path);
    return [
      ...header,
      `<li class="file ${file.reviewed ? "reviewed" : ""} ${state.path === file.path ? "active" : ""}"
           data-path="${encodeURIComponent(file.path)}" title="${file.path}">
         <input type="checkbox" class="file-check" ${file.reviewed ? "checked" : ""} />
         <span class="status-dot status-${file.status}">${statusLetter[file.status] ?? "M"}</span>
         <span class="file-name">${escapeHtml(name ?? "")}</span>
         ${comments ? `<span class="churn" title="${comments} comment(s)">💬${comments}</span>` : ""}
       </li>`,
    ];
  });
  el("file-list").innerHTML =
    rows.join("") ||
    (state.scope === "overview" ? "" : '<li class="dir-label">no files match</li>');
};

const commentsFor = (path: string): DisplayComment[] => {
  const drafts: DraftComment[] = state
    .session!.drafts.filter((draft) => draft.path === path)
    .map((draft) => ({ ...draft, isDraft: true as const }));
  const published: PublishedComment[] = state.comments.review.filter(
    (comment) => comment.path === path,
  );
  return [...published, ...drafts];
};

const LONG_COMMENT = 600;

const commentBody = (text: string): string =>
  text.length <= LONG_COMMENT
    ? `<div class="comment-body">${markdown(text)}</div>`
    : `<details class="comment-body">
         <summary>${escapeHtml(text.slice(0, 180))}… <em>show all</em></summary>
         <div>${markdown(text)}</div>
       </details>`;

const commentCard = (comment: DisplayComment): string =>
  `<div class="comment-card ${comment.isDraft ? "draft" : ""}">
     <header>
       <span>${comment.isDraft ? "Pending draft" : escapeHtml(comment.author ?? "")}</span>
       ${
         comment.isDraft
           ? `<button class="btn btn-ghost" data-delete-draft="${comment.id}">Discard</button>`
           : `<button class="btn btn-ghost" data-reply="${comment.id}">Reply</button>`
       }
     </header>
     ${commentBody(comment.body)}
   </div>`;

const commentRows = (path: string, side: Side, number: number, columns: number): string => {
  const matches = commentsFor(path).filter(
    (comment) => (comment.side ?? "RIGHT") === side && comment.line === number,
  );
  if (matches.length === 0) return "";
  return `<tr class="comment-row"><td colspan="${columns}">${matches.map(commentCard).join("")}</td></tr>`;
};

const unifiedRows = (file: DiffFile, language: string | null): string =>
  file.hunks
    .map((hunk) => {
      const head = `<tr class="hunk-head"><td colspan="3">@@ -${hunk.oldStart} +${hunk.newStart} @@ ${escapeHtml(hunk.header)}</td></tr>`;
      const body = hunk.lines
        .map((line) => {
          const side: Side = line.type === "del" ? "LEFT" : "RIGHT";
          const number = line.type === "del" ? line.oldNumber : line.newNumber;
          const marker = line.type === "add" ? "+" : line.type === "del" ? "−" : " ";
          const focused = state.focusLine === `${side}:${number}` ? "focus" : "";
          const button = number
            ? `<button class="comment-button" data-comment-side="${side}" data-comment-line="${number}">+</button>`
            : "";
          return (
            `<tr class="${line.type} ${focused}" data-side="${side}" data-line="${number ?? ""}">
               <td class="num">${line.oldNumber ?? ""}</td>
               <td class="num">${line.newNumber ?? ""}</td>
               <td class="code">${button}<span class="marker">${marker}</span>${highlight(line.text, language)}</td>
             </tr>` + (number ? commentRows(file.displayPath ?? "", side, number, 3) : "")
          );
        })
        .join("");
      return head + body;
    })
    .join("");

interface LinePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pairs deletions with additions so both columns line up in split view. */
const splitPairs = (lines: DiffLine[]): LinePair[] => {
  const pairs: LinePair[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.type === "context") {
      pairs.push({ left: line, right: line });
      index += 1;
      continue;
    }
    if (line.type === "meta") {
      index += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (index < lines.length && lines[index]!.type === "del") dels.push(lines[index++]!);
    while (index < lines.length && lines[index]!.type === "add") adds.push(lines[index++]!);
    if (dels.length === 0 && adds.length === 0) index += 1;
    for (let offset = 0; offset < Math.max(dels.length, adds.length); offset += 1) {
      pairs.push({ left: dels[offset] ?? null, right: adds[offset] ?? null });
    }
  }
  return pairs;
};

const splitCell = (line: DiffLine | null, language: string | null, side: Side): string => {
  if (!line) return '<td class="num"></td><td class="code"></td>';
  const number = side === "LEFT" ? line.oldNumber : line.newNumber;
  const button = number
    ? `<button class="comment-button" data-comment-side="${side}" data-comment-line="${number}">+</button>`
    : "";
  return `<td class="num">${number ?? ""}</td><td class="code">${button}${highlight(line.text, language)}</td>`;
};

const splitRows = (file: DiffFile, language: string | null): string =>
  file.hunks
    .map((hunk) => {
      const head = `<tr class="hunk-head"><td colspan="4">@@ -${hunk.oldStart} +${hunk.newStart} @@ ${escapeHtml(hunk.header)}</td></tr>`;
      const body = splitPairs(hunk.lines)
        .map(({ left, right }) => {
          const rowClass =
            left && right && left === right
              ? "context"
              : right && !left
                ? "add"
                : left && !right
                  ? "del"
                  : "mixed";
          const anchor = right?.newNumber ?? null;
          return (
            `<tr class="${rowClass}" data-side="RIGHT" data-line="${anchor ?? ""}">
               ${splitCell(left, language, "LEFT")}${splitCell(right, language, "RIGHT")}
             </tr>` + (anchor ? commentRows(file.displayPath ?? "", "RIGHT", anchor, 4) : "")
          );
        })
        .join("");
      return head + body;
    })
    .join("");

const renderContentHead = () => {
  if (state.scope === "overview") {
    el("content-head").innerHTML = '<div><span class="content-path">Conversation</span></div>';
    return;
  }
  if (!state.path) {
    el("content-head").innerHTML = "";
    return;
  }
  const file = fileEntry(state.path);
  const scopeLabel =
    state.scope === "head"
      ? "cumulative"
      : `commit ${state.session!.commits.find((c) => c.oid === state.scope)?.short}`;
  el("content-head").innerHTML = `
    <div>
      <span class="content-path">${escapeHtml(state.path)}</span>
      <span class="chip">${scopeLabel}</span>
      ${file?.status === "renamed" ? `<span class="chip">from ${escapeHtml(file.oldPath ?? "")}</span>` : ""}
    </div>
    <div class="content-actions">
      <button class="btn" id="btn-context" title="Cycle diff context (x)">Context: ${contextLabel()}</button>
      <button class="btn" id="btn-view">${state.view === "unified" ? "Split view" : "Unified view"}</button>
      <label class="toggle-hide">
        <input type="checkbox" id="head-reviewed" ${file?.reviewed ? "checked" : ""} />
        Reviewed
      </label>
    </div>`;
};

const renderOverview = () => {
  const { pr } = state.session!;
  el("diff").innerHTML = `<div class="overview">
    <h2>${escapeHtml(pr.title)}</h2>
    <div class="comment-body">${markdown(pr.body ?? "")}</div>
    <hr />
    ${state.comments.issue
      .map(
        (comment) => `<div class="comment-card">
          <header><span>${escapeHtml(comment.author ?? "")}</span></header>
          ${commentBody(comment.body)}
        </div>`,
      )
      .join("")}
  </div>`;
};

const renderDiff = () => {
  renderContentHead();
  const container = el("diff");
  if (state.scope === "overview") return renderOverview();
  if (!state.path) {
    container.innerHTML = '<div class="empty">Select a file</div>';
    return;
  }
  const file = state.diff?.find((entry) => entry.displayPath === state.path) ?? state.diff?.[0];
  if (!file) {
    container.innerHTML = '<div class="empty">No textual diff for this file</div>';
    return;
  }
  if (file.binary) {
    container.innerHTML = '<div class="empty">Binary file</div>';
    return;
  }
  const language = languageFor(state.path);
  const rows = state.view === "split" ? splitRows(file, language) : unifiedRows(file, language);
  container.innerHTML = `<table class="diff-table">${rows}</table>`;
  container.scrollTop = 0;
};

/** Keeps the location hash in step, so a view can be bookmarked or shared. */
const syncHash = () => {
  const params = new URLSearchParams();
  if (state.path) params.set("file", state.path);
  if (state.scope !== "head") params.set("commit", state.scope);
  if (state.view !== "unified") params.set("view", state.view);
  const hash = params.toString();
  if (hash !== location.hash.slice(1)) history.replaceState(null, "", hash ? `#${hash}` : " ");
};

const readHash = (): string | null => {
  const params = new URLSearchParams(location.hash.slice(1));
  const view = params.get("view");
  if (view && isViewMode(view)) state.view = view;
  const commit = params.get("commit");
  if (commit) state.scope = commit;
  return params.get("file");
};

const render = () => {
  renderHeader();
  renderCommitRail();
  renderFileList();
  renderDiff();
  syncHash();
};

/* ------------------------------------------------------------------ actions */

const loadDiff = async () => {
  if (!state.path) {
    state.diff = null;
    return;
  }
  const params = new URLSearchParams({ path: state.path, context: String(state.context) });
  const commit = currentCommit();
  if (commit) params.set("commit", commit);
  state.diff = await api<DiffFile[]>(`/api/diff?${params}`);
};

const selectFile = async (path: string | null) => {
  state.path = path;
  state.focusLine = null;
  await loadDiff();
  render();
};

const selectScope = async (scope: string) => {
  state.scope = scope;
  if (scope === "overview") {
    state.path = null;
    state.diff = null;
    render();
    return;
  }
  const files = visibleFiles();
  state.path = files.find((file) => !file.reviewed)?.path ?? files[0]?.path ?? null;
  await loadDiff();
  render();
};

const setReviewed = async (
  path: string,
  reviewed: boolean,
  { advance = false }: { advance?: boolean } = {},
) => {
  const before = visibleFiles().map((file) => file.path);
  const result = await post<ReviewedResult>("/api/reviewed", {
    path,
    commit: currentCommit(),
    reviewed,
  });
  state.session!.summary = result.summary;
  // The verdict is per blob, so every view showing that same blob flips with it.
  const applyTo = (entry: SessionFile) => {
    if (entry.path === path && entry.blob === result.blob) entry.reviewed = reviewed;
  };
  state.session!.headFiles.forEach(applyTo);
  for (const commit of state.session!.commits) {
    commit.files.forEach(applyTo);
    commit.reviewedCount = commit.files.filter((entry) => entry.reviewed).length;
  }
  if (advance && reviewed) {
    const remaining = visibleFiles();
    const next =
      remaining.find(
        (entry) => !entry.reviewed && before.indexOf(entry.path) > before.indexOf(path),
      ) ?? remaining.find((entry) => !entry.reviewed);
    if (next) return selectFile(next.path);
  }
  render();
};

const markAllInScope = async () => {
  const paths = filesInScope().map((file) => file.path);
  await post("/api/reviewed/bulk", { paths, commit: currentCommit(), reviewed: true });
  state.session = await api<Session>("/api/session");
  toast(`Marked ${paths.length} file(s) reviewed`);
  render();
};

const addDraft = async ({ side, line, body }: { side: Side; line: number; body: string }) => {
  const { drafts } = await post<DraftsResult>("/api/drafts", {
    path: state.path,
    side,
    line,
    body,
  });
  state.session!.drafts = drafts;
  render();
};

const deleteDraft = async (id: string) => {
  const { drafts } = await post<DraftsResult>("/api/drafts/delete", { id });
  state.session!.drafts = drafts;
  render();
};

const openCommentBox = (row: HTMLElement, side: Side, line: string | number) => {
  if (row.nextElementSibling?.classList.contains("composer")) return;
  const columns = state.view === "split" ? 4 : 3;
  const composer = document.createElement("tr");
  composer.className = "comment-row composer";
  composer.innerHTML = `<td colspan="${columns}">
    <div class="comment-card draft">
      <header><span>New comment on line ${line}</span></header>
      <textarea placeholder="Leave a comment…"></textarea>
      <div class="row">
        <button class="btn" data-cancel>Cancel</button>
        <button class="btn btn-primary" data-save>Add draft</button>
      </div>
    </div></td>`;
  row.after(composer);
  const textarea = composer.querySelector("textarea")!;
  textarea.focus();
  const saveButton = requireEl(composer, "[data-save]");
  requireEl(composer, "[data-cancel]").addEventListener("click", () => composer.remove());
  saveButton.addEventListener("click", async () => {
    const body = textarea.value.trim();
    if (!body) {
      composer.remove();
      return;
    }
    await addDraft({ side, line: Number(line), body });
  });
  textarea.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      saveButton.click();
    }
    if (event.key === "Escape") composer.remove();
  });
};

const openReplyBox = (card: HTMLElement, commentId: string | number) => {
  if (card.querySelector(".reply-box")) return;
  const box = document.createElement("div");
  box.className = "reply-box";
  box.innerHTML = `<textarea placeholder="Reply…"></textarea>
    <div class="row">
      <button class="btn" data-cancel>Cancel</button>
      <button class="btn btn-primary" data-send>Reply</button>
    </div>`;
  card.append(box);
  const textarea = box.querySelector("textarea")!;
  textarea.focus();
  requireEl(box, "[data-cancel]").addEventListener("click", () => box.remove());
  requireEl(box, "[data-send]").addEventListener("click", async () => {
    const body = textarea.value.trim();
    if (!body) {
      box.remove();
      return;
    }
    // Replies post immediately; GitHub has no draft state for them.
    await post("/api/reply", { commentId: Number(commentId), body });
    state.comments = await api<CommentsPayload>("/api/comments");
    toast("Reply posted");
    render();
  });
};

const syncViewed = async () => {
  toast("Syncing…");
  const result = await post<SyncResult>("/api/sync");
  toast(`Synced ${result.pushed} change(s) of ${result.total} files`);
};

const refresh = async () => {
  toast("Refreshing…");
  state.session = await post<Session>("/api/refresh");
  state.comments = await api<CommentsPayload>("/api/comments");
  if (!fileEntry(state.path)) state.path = visibleFiles()[0]?.path ?? null;
  await loadDiff();
  render();
  toast("Up to date");
};

const renderDrawer = () => {
  el("review-body", HTMLTextAreaElement).value = state.session!.reviewBody ?? "";
  el("drafts").innerHTML =
    state
      .session!.drafts.map(
        (draft) => `<div class="draft-item">
          <div class="loc">${escapeHtml(draft.path)}:${draft.line}</div>
          <div class="comment-body">${escapeHtml(draft.body)}</div>
          <div class="row"><button class="btn btn-ghost" data-delete-draft="${draft.id}">Discard</button></div>
        </div>`,
      )
      .join("") || '<div class="loc">No pending inline comments.</div>';
};

const submitReview = async () => {
  const checkedEvent = document.querySelector('input[name="event"]:checked');
  if (!(checkedEvent instanceof HTMLInputElement)) throw new Error("no review event selected");
  const event = checkedEvent.value;
  const body = el("review-body", HTMLTextAreaElement).value;
  try {
    const result = await post<SubmitResult>("/api/submit", { event, body });
    toast(`Review submitted (${result.state?.toLowerCase() ?? "ok"})`);
    el("drawer").classList.add("hidden");
    state.session = await api<Session>("/api/session");
    state.comments = await api<CommentsPayload>("/api/comments");
    render();
  } catch (error) {
    toast(`Submit failed: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/* ------------------------------------------------------------------- events */

el("commit-rail").addEventListener("click", (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const node = event.target.closest(".commit");
  if (node instanceof HTMLElement) void selectScope(node.dataset.scope!);
});

el("file-list").addEventListener("click", async (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const target = event.target;
  const node = target.closest(".file");
  if (!(node instanceof HTMLElement)) return;
  const path = decodeURIComponent(node.dataset.path!);
  if (target instanceof HTMLInputElement && target.classList.contains("file-check")) {
    await setReviewed(path, target.checked, { advance: true });
    return;
  }
  void selectFile(path);
});

el("diff").addEventListener("click", (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const target = event.target;
  const commentButton = target.closest(".comment-button");
  if (commentButton instanceof HTMLElement) {
    const sideValue = commentButton.dataset.commentSide;
    const tr = commentButton.closest("tr");
    if (sideValue && isSide(sideValue) && tr instanceof HTMLElement) {
      openCommentBox(tr, sideValue, commentButton.dataset.commentLine!);
    }
    return;
  }
  const discard = target.closest("[data-delete-draft]");
  if (discard instanceof HTMLElement) void deleteDraft(discard.dataset.deleteDraft!);
  const reply = target.closest("[data-reply]");
  if (reply instanceof HTMLElement) {
    const card = reply.closest(".comment-card");
    if (card instanceof HTMLElement) openReplyBox(card, reply.dataset.reply!);
    return;
  }
  const row = target.closest("tr[data-line]");
  if (row instanceof HTMLElement && row.dataset.line) {
    state.focusLine = `${row.dataset.side}:${row.dataset.line}`;
    document.querySelectorAll("tr.focus").forEach((node) => node.classList.remove("focus"));
    row.classList.add("focus");
  }
});

const cycleContext = async () => {
  state.context =
    CONTEXT_STEPS[(CONTEXT_STEPS.indexOf(state.context) + 1) % CONTEXT_STEPS.length] ??
    state.context;
  await loadDiff();
  renderDiff();
};

el("content-head").addEventListener("click", async (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const target = event.target;
  if (target.id === "btn-context") await cycleContext();
  if (target.id === "btn-view") {
    state.view = state.view === "unified" ? "split" : "unified";
    localStorage.setItem("purr.view", state.view);
    renderDiff();
  }
  if (target.id === "head-reviewed" && target instanceof HTMLInputElement) {
    await setReviewed(state.path!, target.checked, { advance: true });
  }
});

el("file-filter").addEventListener("input", (event) => {
  if (event.target instanceof HTMLInputElement) state.filter = event.target.value;
  renderFileList();
});

el("hide-reviewed").addEventListener("change", (event) => {
  if (event.target instanceof HTMLInputElement) state.hideReviewed = event.target.checked;
  renderFileList();
});

el("btn-sync").addEventListener("click", syncViewed);
el("btn-refresh").addEventListener("click", refresh);
el("btn-submit").addEventListener("click", () => {
  renderDrawer();
  el("drawer").classList.remove("hidden");
});
el("drawer-close").addEventListener("click", () => el("drawer").classList.add("hidden"));
el("btn-do-submit").addEventListener("click", submitReview);
el("drawer").addEventListener("click", (event) => {
  if (!(event.target instanceof HTMLElement)) return;
  const discard = event.target.closest("[data-delete-draft]");
  if (discard instanceof HTMLElement) {
    void deleteDraft(discard.dataset.deleteDraft!).then(renderDrawer);
  }
});
el("review-body", HTMLTextAreaElement).addEventListener("change", (event) => {
  if (event.target instanceof HTMLTextAreaElement) {
    void post("/api/review-body", { body: event.target.value });
  }
});

const moveFile = (delta: number) => {
  const files = visibleFiles();
  const index = files.findIndex((file) => file.path === state.path);
  const next = files[Math.min(Math.max(index + delta, 0), files.length - 1)];
  if (next) void selectFile(next.path);
};

const moveCommit = (delta: number) => {
  const scopes = ["overview", "head", ...state.session!.commits.map((commit) => commit.oid)];
  const index = scopes.indexOf(state.scope);
  const next = scopes[Math.min(Math.max(index + delta, 0), scopes.length - 1)];
  if (next) void selectScope(next);
};

document.addEventListener("keydown", (event) => {
  const target = event.target instanceof HTMLElement ? event.target : null;
  const typing = target ? ["INPUT", "TEXTAREA"].includes(target.tagName) : false;
  if (event.key === "Escape") {
    el("help").classList.add("hidden");
    el("drawer").classList.add("hidden");
    if (typing) target?.blur();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
    renderDrawer();
    el("drawer").classList.remove("hidden");
    return;
  }
  if (typing) return;

  const actions: Record<string, () => void | Promise<void>> = {
    j: () => moveFile(1),
    k: () => moveFile(-1),
    "]": () => moveCommit(1),
    "[": () => moveCommit(-1),
    r: () => {
      if (state.path)
        void setReviewed(state.path, !fileEntry(state.path)?.reviewed, { advance: true });
    },
    a: markAllInScope,
    v: () => {
      state.view = state.view === "unified" ? "split" : "unified";
      localStorage.setItem("purr.view", state.view);
      renderDiff();
    },
    s: syncViewed,
    x: cycleContext,
    "/": () => el("file-filter").focus(),
    "?": () => {
      el("help").classList.toggle("hidden");
    },
    c: () => {
      if (!state.focusLine) {
        toast("Click a line first");
        return;
      }
      const [side, line] = state.focusLine.split(":");
      if (!side || !isSide(side) || !line) return;
      const row = document.querySelector(`tr[data-side="${side}"][data-line="${line}"]`);
      if (row instanceof HTMLElement) openCommentBox(row, side, line);
    },
  };
  const action = actions[event.key];
  if (!action) return;
  event.preventDefault();
  void action();
});

/* -------------------------------------------------------------------- boot */

const boot = async () => {
  state.session = await api<Session>("/api/session");
  state.comments = await api<CommentsPayload>("/api/comments").catch(() => ({
    review: [],
    issue: [],
  }));
  const requested = readHash();
  const first = visibleFiles();
  state.path =
    (requested && first.some((file) => file.path === requested) ? requested : null) ??
    first.find((file) => !file.reviewed)?.path ??
    first[0]?.path ??
    null;
  await loadDiff();
  render();
};

boot().catch((error: Error) => {
  el("diff").innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
});
