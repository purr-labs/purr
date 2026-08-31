// Pluggable diff viewers for the TUI. Each one takes raw unified-diff text on
// stdin (or, for difftastic, gets driven through git) and renders it full screen.

import { spawnSync, execFileSync } from 'node:child_process';

const has = (binary) => {
  try {
    execFileSync('command', ['-v', binary], { shell: '/bin/sh', stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const pagerFor = (command) => `${command} | less -R --quit-if-one-screen --no-init`;

export const VIEWERS = {
  builtin: {
    label: 'builtin (git color)',
    available: () => true,
    run: (diff) => pipe(pagerFor('cat'), diff),
  },
  delta: {
    label: 'delta',
    available: () => has('delta'),
    run: (diff) => pipe('delta --paging=always', diff),
  },
  'diff-so-fancy': {
    label: 'diff-so-fancy',
    available: () => has('diff-so-fancy'),
    run: (diff) => pipe(pagerFor('diff-so-fancy'), diff),
  },
  bat: {
    label: 'bat',
    available: () => has('bat'),
    run: (diff) => pipe('bat --language diff --paging always', diff),
  },
  difftastic: {
    label: 'difftastic (structural)',
    available: () => has('difft'),
    // difftastic compares trees, so it runs through git rather than over a patch.
    run: (_diff, { range, path }) =>
      spawnSync(
        '/bin/sh',
        [
          '-c',
          `GIT_EXTERNAL_DIFF=difft git diff --ext-diff ${range.join(' ')} -- ${shellQuote(path)} | less -R --no-init`,
        ],
        { stdio: 'inherit' },
      ),
  },
};

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

const pipe = (command, input) =>
  spawnSync('/bin/sh', ['-c', command], { input, stdio: ['pipe', 'inherit', 'inherit'] });

export const availableViewers = () =>
  Object.entries(VIEWERS)
    .filter(([, viewer]) => viewer.available())
    .map(([name]) => name);

export const resolveViewer = (requested) => {
  const available = availableViewers();
  if (requested && available.includes(requested)) return requested;
  if (requested) {
    console.error(`viewer "${requested}" not found; available: ${available.join(', ')}`);
  }
  const preferred = ['delta', 'diff-so-fancy', 'bat', 'builtin'];
  return preferred.find((name) => available.includes(name)) ?? 'builtin';
};
