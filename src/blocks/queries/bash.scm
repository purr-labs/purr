; The captures are in docs/language-support.md.

(function_definition name: (_) @name body: (compound_statement) @body) @block.function
(function_definition
  name: (_) @name body: (subshell "(" @open ")" @close) @body) @block.function

; The first branch has no node, and the word that closes one is the first of the next. The opener ends
; with the condition: `then`, and a comment before it, are no part of that.
((if_statement (_) @head . (comment)* . "then" @open "fi" @close) @block.if @body
  (#not-match? @head "^#"))
((if_statement (_) @head . (comment)* . "then" @open (else_clause "else" @close)) @block.if @body
  (#not-match? @head "^#"))
((if_statement (_) @head . (comment)* . "then" @open (elif_clause "elif" @close)) @block.if @body
  (#not-match? @head "^#"))
((if_statement
  (elif_clause (_) @head . (comment)* . "then" @open) @block.else @body
  . (comment)* . "fi" @close) @else.in
  (#not-match? @head "^#"))
((if_statement
  (elif_clause (_) @head . (comment)* . "then" @open) @block.else @body
  . (comment)* . (elif_clause "elif" @close)) @else.in
  (#not-match? @head "^#"))
((if_statement
  (elif_clause (_) @head . (comment)* . "then" @open) @block.else @body
  . (comment)* . (else_clause "else" @close)) @else.in
  (#not-match? @head "^#"))
(if_statement (else_clause "else" @open) @block.else @body "fi" @close) @else.in

; So does that of a loop.
((for_statement (_) @head . (comment)* . (do_group "do" @open "done" @close) @body) @block.loop
  (#not-match? @head "^#"))
(c_style_for_statement "))" @head (do_group "do" @open "done" @close) @body) @block.loop
(c_style_for_statement body: (compound_statement) @body) @block.loop
((while_statement (_) @head . (comment)* . (do_group "do" @open "done" @close) @body) @block.loop
  (#not-match? @head "^#"))

(case_statement "in" @open "esac" @close) @block.switch @body
(case_item ")" @open . (_)) @block.case @body
; After an item that lost its `)`, the next `)` in its code is read as that of an item. A @head without
; a @close makes no block.
(case_statement (ERROR) . (case_item ")" @open @head . (_)) @block.case @body)

(compound_statement) @block.scope @body
; `a && {` says when. The first group of a list says nothing.
(list ["&&" "||"] . (compound_statement) @block.block @body)
(subshell "(" @open ")" @close) @block.scope @body
(command_substitution "$(" @open ")" @close) @block.scope @body

(array "(" @open ")" @close) @block.array @body

; Words of a block that were read as commands: another word of it is gone or misspelt. Right code can
; be misread too, like `time {`, and has both words.
((command name: (command_name (word) @_word)) @misread.open
  (#any-of? @_word "then" "do"))
((command name: (command_name (word) @_word) argument: (word) @_brace) @misread.open
  (#any-of? @_word "time" "coproc" "!")
  (#eq? @_brace "{"))
((command name: (command_name (word) @_word)) @misread.close
  (#any-of? @_word "fi" "done" "}"))
; The line between the two sides of a conflict is a command too.
((command_name (word) @misread)
  (#any-of? @misread "elif" "else" "esac" "======="))
