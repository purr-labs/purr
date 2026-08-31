const api = async (path, options) => {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { 'content-type': 'application/json' } : undefined,
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || payload.error || 'request failed');
  return payload;
};

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

const el = (id) => document.getElementById(id);

const state = {
  session: null,
  scope: 'head', // 'head' or a commit oid
  path: null,
  view: localStorage.getItem('purr.view') ?? 'unified',
  filter: '',
  hideReviewed: false,
  diff: null,
  comments: { review: [], issue: [] },
  focusLine: null,
  context: 3,
};

const CONTEXT_STEPS = [3, 12, 100000];

const contextLabel = () => (state.context >= 100000 ? 'full file' : `${state.context} lines`);

/* ---------------------------------------------------------------- helpers */

const LANGUAGES = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript',
  json: 'json', css: 'css', scss: 'scss', html: 'xml', xml: 'xml', md: 'markdown',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', sh: 'bash',
  yml: 'yaml', yaml: 'yaml', sql: 'sql', graphql: 'graphql', toml: 'ini',
};

const languageFor = (path) => LANGUAGES[path?.split('.').pop()?.toLowerCase()] ?? null;

const escapeHtml = (text) =>
  text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);

const highlight = (text, language) => {
  if (!language || !window.hljs) return escapeHtml(text);
  try {
    return window.hljs.highlight(text, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
};

/**
 * Just enough markdown for PR bodies and comments. Input is escaped first, so
 * the replacements below can never introduce live markup.
 */
const markdown = (text) => {
  const blocks = [];
  const stashed = escapeHtml(text ?? '').replace(/```([\s\S]*?)```/g, (_match, code) => {
    blocks.push(code.replace(/^\w*\n/, ''));
    // NUL cannot survive escapeHtml on real input, so it is a safe placeholder.
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = stashed
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/^###### (.*)$/gm, '<h6>$1</h6>')
    .replace(/^##### (.*)$/gm, '<h5>$1</h5>')
    .replace(/^#### (.*)$/gm, '<h4>$1</h4>')
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<em>$2</em>')
    .replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>')
    .replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ul>$1</ul>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s)<]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
  return inline
    .replace(/\u0000(\d+)\u0000/g, (_match, index) => `<pre><code>${blocks[Number(index)]}</code></pre>`)
    .replace(/\n{2,}/g, '<br><br>')
    .replace(/\n/g, '<br>')
    // Block tags bring their own spacing; a <br> hugging one just adds a gap.
    .replace(/(<br>\s*)+(?=<(?:h[1-6]|ul|li|pre)\b)/g, '')
    .replace(/(?<=<\/(?:h[1-6]|ul|li|pre)>)(\s*<br>)+/g, '');
};

const toast = (message) => {
  const node = el('toast');
  node.textContent = message;
  node.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add('hidden'), 2600);
};

const statusLetter = { added: 'A', removed: 'D', renamed: 'R', modified: 'M', copied: 'C' };

/* ------------------------------------------------------------ data access */

const currentCommit = () => (state.scope === 'head' ? null : state.scope);

const filesInScope = () => {
  if (state.scope === 'overview') return [];
  if (state.scope === 'head') return state.session.headFiles;
  return state.session.commits.find((commit) => commit.oid === state.scope)?.files ?? [];
};

const commentCount = (path) =>
  state.comments.review.filter((comment) => comment.path === path).length +
  state.session.drafts.filter((draft) => draft.path === path).length;

const visibleFiles = () =>
  filesInScope().filter((file) => {
    if (state.hideReviewed && file.reviewed) return false;
    if (!state.filter) return true;
    return file.path.toLowerCase().includes(state.filter.toLowerCase());
  });

const fileEntry = (path) => filesInScope().find((file) => file.path === path) ?? null;

/* --------------------------------------------------------------- renderers */

const renderHeader = () => {
  const { pr, summary } = state.session;
  el('pr-number').textContent = `#${pr.number}`;
  el('pr-heading').textContent = pr.title;
  el('pr-meta').innerHTML = [
    `<span>${pr.author ?? 'unknown'}</span>`,
    `<span class="chip">${pr.headRefName} → ${pr.baseRefName}</span>`,
    `<span class="churn"><span class="plus">+${pr.additions}</span> <span class="minus">−${pr.deletions}</span></span>`,
    pr.isDraft ? '<span class="chip">draft</span>' : '',
    pr.reviewDecision ? `<span class="chip">${pr.reviewDecision.toLowerCase()}</span>` : '',
    `<a class="chip" href="${pr.url}" target="_blank" rel="noreferrer">open on GitHub</a>`,
  ].join('');
  const percent = summary.total ? (summary.reviewed / summary.total) * 100 : 0;
  el('progress-fill').style.width = `${percent}%`;
  el('progress-label').textContent = `${summary.reviewed} / ${summary.total}`;
  const count = state.session.drafts.length;
  el('draft-count').textContent = count;
  el('draft-count').classList.toggle('hidden', count === 0);
};

const renderCommitRail = () => {
  const { commits, summary } = state.session;
  const rows = [
    `<div class="commit ${state.scope === 'overview' ? 'active' : ''}" data-scope="overview">
       <span class="commit-subject"><strong>Conversation</strong></span>
       <span class="commit-badge">${state.comments.issue.length}</span>
       <span class="commit-sub">description and PR comments</span>
     </div>`,
    `<div class="commit ${state.scope === 'head' ? 'active' : ''}" data-scope="head">
       <span class="commit-subject"><strong>All changes</strong></span>
       <span class="commit-badge ${summary.reviewed === summary.total && summary.total ? 'done' : ''}">
         ${summary.reviewed}/${summary.total}
       </span>
       <span class="commit-sub">cumulative diff at head</span>
     </div>`,
    ...commits.map((commit, index) => {
      const done = commit.reviewedCount === commit.files.length && commit.files.length > 0;
      return `<div class="commit ${state.scope === commit.oid ? 'active' : ''}" data-scope="${commit.oid}">
        <span class="commit-subject">${escapeHtml(commit.subject)}</span>
        <span class="commit-badge ${done ? 'done' : ''}">${commit.reviewedCount}/${commit.files.length}</span>
        <span class="commit-sub">${index + 1}. ${commit.short} · ${escapeHtml(commit.author)}</span>
      </div>`;
    }),
  ];
  el('commit-rail').innerHTML = rows.join('');
};

const directoryOf = (path) => {
  const parts = path.split('/');
  return parts.length > 1 ? parts.slice(0, -1).join('/') : '';
};

const renderFileList = () => {
  const files = visibleFiles();
  let lastDir = null;
  const rows = files.flatMap((file) => {
    const dir = directoryOf(file.path);
    const header = dir === lastDir ? [] : [`<li class="dir-label" title="${dir}">${dir || '/'}</li>`];
    lastDir = dir;
    const name = file.path.split('/').pop();
    const comments = commentCount(file.path);
    return [
      ...header,
      `<li class="file ${file.reviewed ? 'reviewed' : ''} ${state.path === file.path ? 'active' : ''}"
           data-path="${encodeURIComponent(file.path)}" title="${file.path}">
         <input type="checkbox" class="file-check" ${file.reviewed ? 'checked' : ''} />
         <span class="status-dot status-${file.status}">${statusLetter[file.status] ?? 'M'}</span>
         <span class="file-name">${escapeHtml(name)}</span>
         ${comments ? `<span class="churn" title="${comments} comment(s)">💬${comments}</span>` : ''}
       </li>`,
    ];
  });
  el('file-list').innerHTML =
    rows.join('') ||
    (state.scope === 'overview' ? '' : '<li class="dir-label">no files match</li>');
};

const commentsFor = (path) => {
  const drafts = state.session.drafts
    .filter((draft) => draft.path === path)
    .map((draft) => ({ ...draft, isDraft: true }));
  const published = state.comments.review.filter((comment) => comment.path === path);
  return [...published, ...drafts];
};

const LONG_COMMENT = 600;

const commentBody = (text) =>
  text.length <= LONG_COMMENT
    ? `<div class="comment-body">${markdown(text)}</div>`
    : `<details class="comment-body">
         <summary>${escapeHtml(text.slice(0, 180))}… <em>show all</em></summary>
         <div>${markdown(text)}</div>
       </details>`;

const commentCard = (comment) =>
  `<div class="comment-card ${comment.isDraft ? 'draft' : ''}">
     <header>
       <span>${comment.isDraft ? 'Pending draft' : escapeHtml(comment.author ?? '')}</span>
       ${
         comment.isDraft
           ? `<button class="btn btn-ghost" data-delete-draft="${comment.id}">Discard</button>`
           : `<button class="btn btn-ghost" data-reply="${comment.id}">Reply</button>`
       }
     </header>
     ${commentBody(comment.body)}
   </div>`;

const lineKey = (line) => `${line.side}:${line.number}`;

const commentRows = (path, side, number, columns) => {
  const matches = commentsFor(path).filter(
    (comment) => (comment.side ?? 'RIGHT') === side && comment.line === number,
  );
  if (matches.length === 0) return '';
  return `<tr class="comment-row"><td colspan="${columns}">${matches.map(commentCard).join('')}</td></tr>`;
};

const unifiedRows = (file, language) =>
  file.hunks
    .map((hunk) => {
      const head = `<tr class="hunk-head"><td colspan="3">@@ -${hunk.oldStart} +${hunk.newStart} @@ ${escapeHtml(hunk.header)}</td></tr>`;
      const body = hunk.lines
        .map((line) => {
          const side = line.type === 'del' ? 'LEFT' : 'RIGHT';
          const number = line.type === 'del' ? line.oldNumber : line.newNumber;
          const marker = line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' ';
          const focused = state.focusLine === `${side}:${number}` ? 'focus' : '';
          const button = number
            ? `<button class="comment-button" data-comment-side="${side}" data-comment-line="${number}">+</button>`
            : '';
          return (
            `<tr class="${line.type} ${focused}" data-side="${side}" data-line="${number ?? ''}">
               <td class="num">${line.oldNumber ?? ''}</td>
               <td class="num">${line.newNumber ?? ''}</td>
               <td class="code">${button}<span class="marker">${marker}</span>${highlight(line.text, language)}</td>
             </tr>` + (number ? commentRows(file.displayPath, side, number, 3) : '')
          );
        })
        .join('');
      return head + body;
    })
    .join('');

/** Pairs deletions with additions so both columns line up in split view. */
const splitPairs = (lines) => {
  const pairs = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.type === 'context') {
      pairs.push({ left: line, right: line });
      index += 1;
      continue;
    }
    if (line.type === 'meta') {
      index += 1;
      continue;
    }
    const dels = [];
    const adds = [];
    while (index < lines.length && lines[index].type === 'del') dels.push(lines[index++]);
    while (index < lines.length && lines[index].type === 'add') adds.push(lines[index++]);
    if (dels.length === 0 && adds.length === 0) index += 1;
    for (let offset = 0; offset < Math.max(dels.length, adds.length); offset += 1) {
      pairs.push({ left: dels[offset] ?? null, right: adds[offset] ?? null });
    }
  }
  return pairs;
};

const splitCell = (line, language, side) => {
  if (!line) return '<td class="num"></td><td class="code"></td>';
  const number = side === 'LEFT' ? line.oldNumber : line.newNumber;
  const button = number
    ? `<button class="comment-button" data-comment-side="${side}" data-comment-line="${number}">+</button>`
    : '';
  return `<td class="num">${number ?? ''}</td><td class="code">${button}${highlight(line.text, language)}</td>`;
};

const splitRows = (file, language) =>
  file.hunks
    .map((hunk) => {
      const head = `<tr class="hunk-head"><td colspan="4">@@ -${hunk.oldStart} +${hunk.newStart} @@ ${escapeHtml(hunk.header)}</td></tr>`;
      const body = splitPairs(hunk.lines)
        .map(({ left, right }) => {
          const rowClass =
            left && right && left === right ? 'context' : right && !left ? 'add' : left && !right ? 'del' : 'mixed';
          const anchor = right?.newNumber ?? null;
          return (
            `<tr class="${rowClass}" data-side="RIGHT" data-line="${anchor ?? ''}">
               ${splitCell(left, language, 'LEFT')}${splitCell(right, language, 'RIGHT')}
             </tr>` + (anchor ? commentRows(file.displayPath, 'RIGHT', anchor, 4) : '')
          );
        })
        .join('');
      return head + body;
    })
    .join('');

const renderContentHead = () => {
  if (state.scope === 'overview') {
    el('content-head').innerHTML = '<div><span class="content-path">Conversation</span></div>';
    return;
  }
  if (!state.path) {
    el('content-head').innerHTML = '';
    return;
  }
  const file = fileEntry(state.path);
  const scopeLabel =
    state.scope === 'head'
      ? 'cumulative'
      : `commit ${state.session.commits.find((c) => c.oid === state.scope)?.short}`;
  el('content-head').innerHTML = `
    <div>
      <span class="content-path">${escapeHtml(state.path)}</span>
      <span class="chip">${scopeLabel}</span>
      ${file?.status === 'renamed' ? `<span class="chip">from ${escapeHtml(file.oldPath)}</span>` : ''}
    </div>
    <div class="content-actions">
      <button class="btn" id="btn-context" title="Cycle diff context (x)">Context: ${contextLabel()}</button>
      <button class="btn" id="btn-view">${state.view === 'unified' ? 'Split view' : 'Unified view'}</button>
      <label class="toggle-hide">
        <input type="checkbox" id="head-reviewed" ${file?.reviewed ? 'checked' : ''} />
        Reviewed
      </label>
    </div>`;
};

const renderOverview = () => {
  const { pr } = state.session;
  el('diff').innerHTML = `<div class="overview">
    <h2>${escapeHtml(pr.title)}</h2>
    <div class="comment-body">${markdown(pr.body ?? '')}</div>
    <hr />
    ${state.comments.issue
      .map(
        (comment) => `<div class="comment-card">
          <header><span>${escapeHtml(comment.author ?? '')}</span></header>
          ${commentBody(comment.body)}
        </div>`,
      )
      .join('')}
  </div>`;
};

const renderDiff = () => {
  renderContentHead();
  const container = el('diff');
  if (state.scope === 'overview') return renderOverview();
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
  const rows = state.view === 'split' ? splitRows(file, language) : unifiedRows(file, language);
  container.innerHTML = `<table class="diff-table">${rows}</table>`;
  container.scrollTop = 0;
};

/** Keeps the location hash in step, so a view can be bookmarked or shared. */
const syncHash = () => {
  const params = new URLSearchParams();
  if (state.path) params.set('file', state.path);
  if (state.scope !== 'head') params.set('commit', state.scope);
  if (state.view !== 'unified') params.set('view', state.view);
  const hash = params.toString();
  if (hash !== location.hash.slice(1)) history.replaceState(null, '', hash ? `#${hash}` : ' ');
};

const readHash = () => {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get('view')) state.view = params.get('view');
  if (params.get('commit')) state.scope = params.get('commit');
  return params.get('file');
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
  if (currentCommit()) params.set('commit', currentCommit());
  state.diff = await api(`/api/diff?${params}`);
};

const selectFile = async (path) => {
  state.path = path;
  state.focusLine = null;
  await loadDiff();
  render();
};

const selectScope = async (scope) => {
  state.scope = scope;
  if (scope === 'overview') {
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

const setReviewed = async (path, reviewed, { advance = false } = {}) => {
  const before = visibleFiles().map((file) => file.path);
  const result = await post('/api/reviewed', { path, commit: currentCommit(), reviewed });
  state.session.summary = result.summary;
  // The verdict is per blob, so every view showing that same blob flips with it.
  const applyTo = (entry) => {
    if (entry.path === path && entry.blob === result.blob) entry.reviewed = reviewed;
  };
  state.session.headFiles.forEach(applyTo);
  for (const commit of state.session.commits) {
    commit.files.forEach(applyTo);
    commit.reviewedCount = commit.files.filter((entry) => entry.reviewed).length;
  }
  if (advance && reviewed) {
    const remaining = visibleFiles();
    const next =
      remaining.find((entry) => !entry.reviewed && before.indexOf(entry.path) > before.indexOf(path)) ??
      remaining.find((entry) => !entry.reviewed);
    if (next) return selectFile(next.path);
  }
  render();
};

const markAllInScope = async () => {
  const paths = filesInScope().map((file) => file.path);
  await post('/api/reviewed/bulk', { paths, commit: currentCommit(), reviewed: true });
  state.session = await api('/api/session');
  toast(`Marked ${paths.length} file(s) reviewed`);
  render();
};

const addDraft = async ({ side, line, body }) => {
  const { drafts } = await post('/api/drafts', { path: state.path, side, line, body });
  state.session.drafts = drafts;
  render();
};

const deleteDraft = async (id) => {
  const { drafts } = await post('/api/drafts/delete', { id });
  state.session.drafts = drafts;
  render();
};

const openCommentBox = (row, side, line) => {
  if (row.nextElementSibling?.classList.contains('composer')) return;
  const columns = state.view === 'split' ? 4 : 3;
  const composer = document.createElement('tr');
  composer.className = 'comment-row composer';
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
  const textarea = composer.querySelector('textarea');
  textarea.focus();
  composer.querySelector('[data-cancel]').onclick = () => composer.remove();
  composer.querySelector('[data-save]').onclick = async () => {
    const body = textarea.value.trim();
    if (!body) return composer.remove();
    await addDraft({ side, line: Number(line), body });
  };
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      composer.querySelector('[data-save]').click();
    }
    if (event.key === 'Escape') composer.remove();
  });
};

const openReplyBox = (card, commentId) => {
  if (card.querySelector('.reply-box')) return;
  const box = document.createElement('div');
  box.className = 'reply-box';
  box.innerHTML = `<textarea placeholder="Reply…"></textarea>
    <div class="row">
      <button class="btn" data-cancel>Cancel</button>
      <button class="btn btn-primary" data-send>Reply</button>
    </div>`;
  card.append(box);
  const textarea = box.querySelector('textarea');
  textarea.focus();
  box.querySelector('[data-cancel]').onclick = () => box.remove();
  box.querySelector('[data-send]').onclick = async () => {
    const body = textarea.value.trim();
    if (!body) return box.remove();
    // Replies post immediately; GitHub has no draft state for them.
    await post('/api/reply', { commentId: Number(commentId), body });
    state.comments = await api('/api/comments');
    toast('Reply posted');
    render();
  };
};

const syncViewed = async () => {
  toast('Syncing…');
  const result = await post('/api/sync');
  toast(`Synced ${result.pushed} change(s) of ${result.total} files`);
};

const refresh = async () => {
  toast('Refreshing…');
  state.session = await post('/api/refresh');
  state.comments = await api('/api/comments');
  if (!fileEntry(state.path)) state.path = visibleFiles()[0]?.path ?? null;
  await loadDiff();
  render();
  toast('Up to date');
};

const renderDrawer = () => {
  el('review-body').value = state.session.reviewBody ?? '';
  el('drafts').innerHTML =
    state.session.drafts
      .map(
        (draft) => `<div class="draft-item">
          <div class="loc">${escapeHtml(draft.path)}:${draft.line}</div>
          <div class="comment-body">${escapeHtml(draft.body)}</div>
          <div class="row"><button class="btn btn-ghost" data-delete-draft="${draft.id}">Discard</button></div>
        </div>`,
      )
      .join('') || '<div class="loc">No pending inline comments.</div>';
};

const submitReview = async () => {
  const event = document.querySelector('input[name="event"]:checked').value;
  const body = el('review-body').value;
  try {
    const result = await post('/api/submit', { event, body });
    toast(`Review submitted (${result.state?.toLowerCase() ?? 'ok'})`);
    el('drawer').classList.add('hidden');
    state.session = await api('/api/session');
    state.comments = await api('/api/comments');
    render();
  } catch (error) {
    toast(`Submit failed: ${error.message}`);
  }
};

/* ------------------------------------------------------------------- events */

el('commit-rail').addEventListener('click', (event) => {
  const node = event.target.closest('.commit');
  if (node) selectScope(node.dataset.scope);
});

el('file-list').addEventListener('click', async (event) => {
  const node = event.target.closest('.file');
  if (!node) return;
  const path = decodeURIComponent(node.dataset.path);
  if (event.target.classList.contains('file-check')) {
    await setReviewed(path, event.target.checked, { advance: true });
    return;
  }
  selectFile(path);
});

el('diff').addEventListener('click', (event) => {
  const commentButton = event.target.closest('.comment-button');
  if (commentButton) {
    openCommentBox(
      commentButton.closest('tr'),
      commentButton.dataset.commentSide,
      commentButton.dataset.commentLine,
    );
    return;
  }
  const discard = event.target.closest('[data-delete-draft]');
  if (discard) deleteDraft(discard.dataset.deleteDraft);
  const reply = event.target.closest('[data-reply]');
  if (reply) {
    openReplyBox(reply.closest('.comment-card'), reply.dataset.reply);
    return;
  }
  const row = event.target.closest('tr[data-line]');
  if (row && row.dataset.line) {
    state.focusLine = `${row.dataset.side}:${row.dataset.line}`;
    document.querySelectorAll('tr.focus').forEach((node) => node.classList.remove('focus'));
    row.classList.add('focus');
  }
});

const cycleContext = async () => {
  state.context = CONTEXT_STEPS[(CONTEXT_STEPS.indexOf(state.context) + 1) % CONTEXT_STEPS.length];
  await loadDiff();
  renderDiff();
};

el('content-head').addEventListener('click', async (event) => {
  if (event.target.id === 'btn-context') await cycleContext();
  if (event.target.id === 'btn-view') {
    state.view = state.view === 'unified' ? 'split' : 'unified';
    localStorage.setItem('purr.view', state.view);
    renderDiff();
  }
  if (event.target.id === 'head-reviewed') {
    await setReviewed(state.path, event.target.checked, { advance: true });
  }
});

el('file-filter').addEventListener('input', (event) => {
  state.filter = event.target.value;
  renderFileList();
});

el('hide-reviewed').addEventListener('change', (event) => {
  state.hideReviewed = event.target.checked;
  renderFileList();
});

el('btn-sync').addEventListener('click', syncViewed);
el('btn-refresh').addEventListener('click', refresh);
el('btn-submit').addEventListener('click', () => {
  renderDrawer();
  el('drawer').classList.remove('hidden');
});
el('drawer-close').addEventListener('click', () => el('drawer').classList.add('hidden'));
el('btn-do-submit').addEventListener('click', submitReview);
el('drawer').addEventListener('click', (event) => {
  const discard = event.target.closest('[data-delete-draft]');
  if (discard) deleteDraft(discard.dataset.deleteDraft).then(renderDrawer);
});
el('review-body').addEventListener('change', (event) =>
  post('/api/review-body', { body: event.target.value }),
);

const moveFile = (delta) => {
  const files = visibleFiles();
  const index = files.findIndex((file) => file.path === state.path);
  const next = files[Math.min(Math.max(index + delta, 0), files.length - 1)];
  if (next) selectFile(next.path);
};

const moveCommit = (delta) => {
  const scopes = ['overview', 'head', ...state.session.commits.map((commit) => commit.oid)];
  const index = scopes.indexOf(state.scope);
  const next = scopes[Math.min(Math.max(index + delta, 0), scopes.length - 1)];
  if (next) selectScope(next);
};

document.addEventListener('keydown', (event) => {
  const typing = ['INPUT', 'TEXTAREA'].includes(event.target.tagName);
  if (event.key === 'Escape') {
    el('help').classList.add('hidden');
    el('drawer').classList.add('hidden');
    if (typing) event.target.blur();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    renderDrawer();
    el('drawer').classList.remove('hidden');
    return;
  }
  if (typing) return;

  const actions = {
    j: () => moveFile(1),
    k: () => moveFile(-1),
    ']': () => moveCommit(1),
    '[': () => moveCommit(-1),
    r: () => state.path && setReviewed(state.path, !fileEntry(state.path)?.reviewed, { advance: true }),
    a: markAllInScope,
    v: () => {
      state.view = state.view === 'unified' ? 'split' : 'unified';
      localStorage.setItem('purr.view', state.view);
      renderDiff();
    },
    s: syncViewed,
    x: cycleContext,
    '/': () => el('file-filter').focus(),
    '?': () => el('help').classList.toggle('hidden'),
    c: () => {
      if (!state.focusLine) return toast('Click a line first');
      const [side, line] = state.focusLine.split(':');
      const row = document.querySelector(`tr[data-side="${side}"][data-line="${line}"]`);
      if (row) openCommentBox(row, side, line);
    },
  };
  const action = actions[event.key];
  if (!action) return;
  event.preventDefault();
  action();
});

/* -------------------------------------------------------------------- boot */

const boot = async () => {
  state.session = await api('/api/session');
  state.comments = await api('/api/comments').catch(() => ({ review: [], issue: [] }));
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

boot().catch((error) => {
  el('diff').innerHTML = `<div class="empty">${escapeHtml(error.message)}</div>`;
});
