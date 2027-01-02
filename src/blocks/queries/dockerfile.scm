; The captures are in docs/language-support.md.

; A stage runs to the next one.
(from_instruction) @section.entry.1
(comment) @section.comment

; The shell in an instruction is plain text to the grammar.
(_ (shell_command . (shell_fragment) @open) @body .) @block.entry
(env_instruction "ENV" @open) @block.entry @body
(label_instruction "LABEL" @open) @block.entry @body
(json_string_array) @block.array @body

(run_instruction "RUN" @open (shell_command) @head (heredoc_block (heredoc_end) @close) .) @block.entry @body
(copy_instruction "COPY" @open (path) @head . (heredoc_block) (heredoc_block (heredoc_end) @close) .) @block.entry @body
(copy_instruction "COPY" @open (path) @head . (heredoc_block (heredoc_end) @close) .) @block.entry @body
(add_instruction "ADD" @open (path) @head . (heredoc_block) (heredoc_block (heredoc_end) @close) .) @block.entry @body
(add_instruction "ADD" @open (path) @head . (heredoc_block (heredoc_end) @close) .) @block.entry @body

; The grammar takes a line break for a space before the first argument, so an instruction without its
; backslash, or with nothing after it, goes on over the next one. Every line but the last has to end
; with a backslash, or be empty or a comment. `<<` starts a heredoc, whose lines are its own.
((source_file
  [
    (cmd_instruction)
    (entrypoint_instruction)
    (from_instruction)
    (healthcheck_instruction)
    (onbuild_instruction)
    (run_instruction)
    (shell_instruction)
    (workdir_instruction)
  ] @misread)
  (#match? @misread "^(?:(?![ \t]*[#\n])(?:(?!<<)[^\n])*\\\\[ \t]*\n(?:[ \t]*(?:#[^\n]*)?\n)*)*(?![ \t]*[#\n])(?:(?!<<)[^\n])*[^\\\\ \t\n][ \t]*\n"))
; A space after the last path does the same in code that works. That only matters if a stage is lost.
((source_file [(add_instruction) (copy_instruction) (volume_instruction)] @misread)
  (#match? @misread "^(?:(?!<<)[^])*?\n[ \t]*[Ff][Rr][Oo][Mm][ \t]"))
; Of these only the ones without a value: `LABEL maintainer "…"`, an old form, goes on over the next
; line too, but that is an error already.
((source_file [(arg_instruction) (env_instruction) (label_instruction)] @misread)
  (#match? @misread "^[A-Za-z]+(?:[ \t]+[^ \t\n\\\\]+)?[ \t]*\n"))
; After an instruction that goes on, which the grammar ended too early.
(source_file (line_continuation) @misread)
; A line that ends with a backslash takes a line of a conflict in.
((shell_fragment) @misread
  (#match? @misread "^(<<<<<<<|=======|>>>>>>>)( |$)"))
