import { execFileSync, spawnSync } from 'node:child_process';

import { ABSENT_BLOB } from './state.mjs';

const MAX_BUFFER = 64 * 1024 * 1024;

export const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: MAX_BUFFER }).trim();

export const gitOrNull = (...args) => {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: MAX_BUFFER });
  return result.status === 0 ? result.stdout : null;
};

export const insideRepo = () => gitOrNull('rev-parse', '--git-dir') !== null;

/** Fetches the PR head and its base branch, returning the shas to diff between. */
export const fetchPullRequest = ({ number, baseRefName, commits }) => {
  git('fetch', '--quiet', 'origin', `pull/${number}/head`);
  const head = git('rev-parse', 'FETCH_HEAD');
  const firstParent = `${commits[0].oid}^`;
  const baseFetched = gitOrNull('fetch', '--quiet', 'origin', baseRefName) !== null;
  const mergeBase = baseFetched ? gitOrNull('merge-base', 'FETCH_HEAD', head) : null;
  return { head, base: mergeBase?.trim() || git('rev-parse', firstParent) };
};

export const blobAt = (rev, path) => gitOrNull('rev-parse', `${rev}:${path}`)?.trim() ?? ABSENT_BLOB;

/**
 * Blob shas for many paths at one revision. One `cat-file --batch-check` beats a
 * `rev-parse` per file — a 50-commit PR would otherwise spawn hundreds of gits.
 * Missing paths (deleted at this revision) come back as ABSENT_BLOB.
 */
export const blobsAt = (rev, paths) => {
  if (paths.length === 0) return {};
  const result = spawnSync('git', ['cat-file', '--batch-check=%(objectname)'], {
    encoding: 'utf8',
    input: `${paths.map((path) => `${rev}:${path}`).join('\n')}\n`,
    maxBuffer: MAX_BUFFER,
  });
  const lines = (result.stdout ?? '').split('\n').filter(Boolean);
  return Object.fromEntries(
    paths.map((path, index) => {
      const line = lines[index] ?? '';
      return [path, /^[0-9a-f]{40}$/.test(line) ? line : ABSENT_BLOB];
    }),
  );
};

export const commitMeta = (sha) => {
  const [oid, short, author, date, subject] = git(
    'show',
    '--no-patch',
    '--format=%H%n%h%n%an%n%aI%n%s',
    sha,
  ).split('\n');
  return { oid, short, author, date, subject };
};

const STATUS_NAMES = { A: 'added', M: 'modified', D: 'removed', R: 'renamed', C: 'copied' };

/**
 * `--name-status -z` emits `CODE\0path\0` per entry, and `R100\0old\0new\0` for
 * renames, so the token stream has to be walked with a cursor rather than mapped.
 */
const parseNameStatus = (raw) => {
  const tokens = raw.split('\0').filter((token) => token !== '');
  const files = [];
  let index = 0;
  while (index < tokens.length) {
    const code = tokens[index][0];
    const isRename = code === 'R' || code === 'C';
    const oldPath = tokens[index + 1];
    const path = isRename ? tokens[index + 2] : oldPath;
    files.push({ status: STATUS_NAMES[code] ?? 'modified', oldPath, path });
    index += isRename ? 3 : 2;
  }
  return files;
};

/** Files touched by a single commit, with rename tracking. */
export const filesInCommit = (sha) =>
  parseNameStatus(git('show', '--format=', '--name-status', '-z', '-M', sha));

/** Files in the cumulative base..head range. */
export const filesInRange = (base, head) =>
  parseNameStatus(git('diff', '--name-status', '-z', '-M', base, head));

/**
 * Raw unified diff text. `commit` diffs a single commit against its parent;
 * omit it for the cumulative range.
 */
export const rawDiff = ({ base, head, commit, path, context = 3 }) => {
  const range = commit ? [`${commit}^`, commit] : [base, head];
  const args = ['diff', `--unified=${context}`, '-M', '--no-color', ...range];
  if (path) args.push('--', path);
  return gitOrNull(...args) ?? '';
};

export const fileContentAt = (rev, path) => gitOrNull('show', `${rev}:${path}`) ?? '';

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses unified diff text into files and hunks with both line numbers resolved,
 * which is what the split view and the comment anchors need.
 */
export const parseDiff = (text) => {
  const files = [];
  let file = null;
  let hunk = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { oldPath: null, path: null, status: 'modified', binary: false, hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;

    if (line.startsWith('--- ')) {
      const target = line.slice(4);
      file.oldPath = target === '/dev/null' ? null : target.replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      file.path = target === '/dev/null' ? null : target.replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('new file mode')) {
      file.status = 'added';
      continue;
    }
    if (line.startsWith('deleted file mode')) {
      file.status = 'removed';
      continue;
    }
    if (line.startsWith('rename from ')) {
      file.status = 'renamed';
      file.oldPath = line.slice('rename from '.length);
      continue;
    }
    if (line.startsWith('rename to ')) {
      file.status = 'renamed';
      file.path = line.slice('rename to '.length);
      continue;
    }
    if (line.startsWith('Binary files')) {
      file.binary = true;
      continue;
    }

    const header = HUNK_HEADER.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[3]);
      hunk = { header: header[5].trim(), oldStart: oldLine, newStart: newLine, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;

    if (line.startsWith('+')) {
      hunk.lines.push({ type: 'add', oldNumber: null, newNumber: newLine++, text: line.slice(1) });
    } else if (line.startsWith('-')) {
      hunk.lines.push({ type: 'del', oldNumber: oldLine++, newNumber: null, text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      hunk.lines.push({
        type: 'context',
        oldNumber: oldLine++,
        newNumber: newLine++,
        text: line.slice(1),
      });
    } else if (line.startsWith('\\')) {
      hunk.lines.push({ type: 'meta', oldNumber: null, newNumber: null, text: line.slice(2) });
    }
  }

  return files.map((entry) => ({
    ...entry,
    displayPath: entry.path ?? entry.oldPath,
    additions: entry.hunks.reduce(
      (sum, h) => sum + h.lines.filter((l) => l.type === 'add').length,
      0,
    ),
    deletions: entry.hunks.reduce(
      (sum, h) => sum + h.lines.filter((l) => l.type === 'del').length,
      0,
    ),
  }));
};
