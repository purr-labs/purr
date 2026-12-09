# `@purr/ops`: Proof-Carrying Code Operations

Use `@purr/ops` (`purr-ops` CLI or MCP tools) for mechanical refactoring instead of large `edit_file` rewrites. Every operation executes deterministically, updates the working tree atomically, and records cryptographic `PreBlob -> PostBlob` proofs in `refs/notes/ops`.

## Setup (once per clone)

```bash
purr-ops init
```

Installs non-destructive `post-commit`, `post-rewrite`, and `pre-push` hooks so plain `git commit`, `git rebase`, `git commit --amend`, and `git push` seal and sync proofs automatically without commit trailers.

## Tools (`purr-ops mcp` / CLI)

1. **`op_rename({ oldName, newName, paths, range? })`**
   - AST-level identifier rename via Tree-sitter across 1–200 files.
   - Leaves strings, template text, and comments untouched; fails closed on syntax errors or invalid identifiers.
   - CLI: `purr-ops rename --old Session --new Lease --paths src/a.ts,src/b.ts`

2. **`op_move({ srcPath, srcStartLine, srcEndLine, dstPath, dstInsertLine, reindent?, deleteEmptySrc? })`**
   - Moves a 1-based contiguous line block within or across files with exact line correspondence.
   - Supports uniform ASCII `reindent` on non-indentation-significant files.
   - CLI: `purr-ops move --src a.ts --start 10 --end 45 --dst b.ts --insert 1`

3. **`op_delete({ path, startLine, endLine, deleteFile? })`**
   - Excises dead code blocks or entire files cleanly.
   - CLI: `purr-ops delete --path legacy.ts --start 1 --end 80 --delete-file`

4. **`op_status()`**
   - Lists recorded uncommitted steps and residual changes vs `HEAD`.
   - CLI: `purr-ops status`
