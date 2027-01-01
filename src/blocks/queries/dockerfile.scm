; The captures are in docs/language-support.md.

; Instructions are in no other, and the shell in them is plain text to the grammar.
(_ (shell_command . (shell_fragment) @open) @body .) @block.entry
(env_instruction "ENV" @open) @block.entry @body
(label_instruction "LABEL" @open) @block.entry @body
(json_string_array) @block.array @body

(run_instruction "RUN" @open (shell_command) @head (heredoc_block (heredoc_end) @close) .) @block.entry @body
(copy_instruction "COPY" @open (path) @head . (heredoc_block) (heredoc_block (heredoc_end) @close) .) @block.entry @body
(copy_instruction "COPY" @open (path) @head . (heredoc_block (heredoc_end) @close) .) @block.entry @body
(add_instruction "ADD" @open (path) @head . (heredoc_block) (heredoc_block (heredoc_end) @close) .) @block.entry @body
(add_instruction "ADD" @open (path) @head . (heredoc_block (heredoc_end) @close) .) @block.entry @body

; After an instruction that goes on, which the grammar ended too early.
(source_file (line_continuation) @misread)
; A line that ends with a backslash takes a line of a conflict in.
((shell_fragment) @misread
  (#match? @misread "^(<<<<<<<|=======|>>>>>>>)( |$)"))
