// Persisted review state, keyed by git blob sha rather than by path.
//
// A file counts as reviewed when the blob it has at PR head is one you already
// approved. That single rule produces the whole spec: approving at commit 3 and
// having commit 5 rewrite the file yields a new head blob, so it reverts to
// unreviewed, while a file no later commit touches keeps the blob you approved.

import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ABSENT_BLOB = 'absent';

/**
 * Review progress is XDG "state": per the spec, the "current state of the
 * application that can be reused on a restart". XDG applies on macOS too here —
 * that is where `gh`, which purr shells out to, keeps its own state.
 * Resolved per call so the environment can change it (tests, `PURR_STATE_DIR`).
 */
export const stateDir = () =>
  process.env.PURR_STATE_DIR ||
  join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'purr');

const fileFor = (repo, pr) => join(stateDir(), `${repo.replace('/', '__')}__${pr}.json`);

const EMPTY = { approved: {}, drafts: [], reviewBody: '', collapsed: [] };

export const load = (repo, pr) => {
  const path = fileFor(repo, pr);
  if (!existsSync(path)) return { ...EMPTY, approved: {}, drafts: [], collapsed: [] };
  return { ...EMPTY, ...JSON.parse(readFileSync(path, 'utf8')) };
};

export const save = (repo, pr, state) => {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(fileFor(repo, pr), JSON.stringify(state, null, 2));
};

export const listSessions = () => {
  if (!existsSync(stateDir())) return [];
  return readdirSync(stateDir())
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const [owner, repo, pr] = name.replace(/\.json$/, '').split('__');
      return { repo: `${owner}/${repo}`, pr: Number(pr) };
    });
};

export const isApproved = (state, path, blob) => (state.approved[path] ?? []).includes(blob);

export const approve = (state, path, blob) => {
  const blobs = (state.approved[path] ??= []);
  if (!blobs.includes(blob)) blobs.push(blob);
};

export const unapprove = (state, path, blob) => {
  const blobs = state.approved[path];
  if (blobs) state.approved[path] = blobs.filter((b) => b !== blob);
};

export const toggle = (state, path, blob) => {
  const approved = isApproved(state, path, blob);
  if (approved) unapprove(state, path, blob);
  else approve(state, path, blob);
  return !approved;
};

let nextDraftId = 1;

export const addDraft = (state, draft) => {
  const id = `d${Date.now()}${nextDraftId++}`;
  state.drafts.push({ id, ...draft });
  return id;
};

export const removeDraft = (state, id) => {
  state.drafts = state.drafts.filter((draft) => draft.id !== id);
};

export const updateDraft = (state, id, body) => {
  const draft = state.drafts.find((d) => d.id === id);
  if (draft) draft.body = body;
};
