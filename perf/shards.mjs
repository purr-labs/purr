// How the Perf workflow (.github/workflows/perf.yml) splits the scenarios over
// parallel runners, balanced by what each took on them (seconds per run, 2026-12-30,
// in the comments). A scenario runs three times when its outcome is clear; the
// longest ones set how long the whole gate takes. test/perfShards.test.ts checks
// that every scenario is in exactly one shard and every shard is in the workflow.
export const SHARDS = [
  // 73
  ["memory-tabs"],
  // 61, 5
  ["search-dock-drift", "hold-next"],
  // 60, 6
  ["folder-estimate", "prefetch-full"],
  // 32, 31
  ["artifacts-inspector-drift", "conversation-drift"],
  // 24, 11, 14
  ["artifacts-commit-stepping", "artifacts-commit-stepping-control", "request-focus"],
  // 7, 7 (both often measured again beside main), 7, 10
  ["time-to-colour", "artifacts-initial-load", "context-switch", "hover-scroll"],
  // 14, 8, 14, 14
  ["single-full-scroll", "markdown-scroll", "find-scroll", "folder-full-scroll"],
  // 15, 18, 11, 10, 10
  [
    "artifacts-large-markdown",
    "single-estimate",
    "folder-gate-above",
    "folder-unmeasured-scroll",
    "single-unmeasured-scroll",
  ],
];
