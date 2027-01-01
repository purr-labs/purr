; The captures are in docs/language-support.md.

; A condition after a recipe is read as part of it, with the rules and variables it holds. Only one
; with lines of a recipe in it is. Names over several lines without a backslash are the lines of a
; rule that lost its colon.
((rule
  (targets) @_targets
  [":" "::" "&:"] @open
  (recipe
    [
      (recipe_line)
      (conditional (recipe_line))
      (conditional (elsif_directive (recipe_line)))
      (conditional (else_directive (recipe_line)))
      (conditional (conditional (recipe_line)))
    ] @until) @body) @block.entry
  (#not-match? @_targets "[^\\\\]\n"))

; Like a list: the files of a program can take hundreds of lines.
(variable_assignment operator: _ @open value: (_) @body) @block.entry
; A definition that holds the first line of another has lost its end, or has one further down: the
; grammar knows no definition in a definition. One with a line of a conflict can have lost it too.
((define_directive "define" @open name: (_) @head value: (_)? @_value "endef" @close) @block.entry @body
  (#not-match? @_value "(^|\n)( *define[ \t]|<<<<<<< |=======\n|>>>>>>> )"))

; The first branch has no node, and the word that closes one is the first of the next.
(conditional
  condition: (_ . _ @open) @head (_) "endif" @close) @block.if @body
(conditional
  condition: (_ . _ @open) @head (else_directive "else" @close)) @block.if @body
(conditional
  condition: (_ . _ @open) @head (elsif_directive "else" @close)) @block.if @body
(conditional
  (elsif_directive "else" @open condition: (_) @head) @block.else @body . "endif" @close) @else.in
(conditional
  (elsif_directive "else" @open condition: (_) @head) @block.else @body
  . (elsif_directive "else" @close)) @else.in
(conditional
  (elsif_directive "else" @open condition: (_) @head) @block.else @body
  . (else_directive "else" @close)) @else.in
(conditional (else_directive "else" @open) @block.else @body "endif" @close) @else.in

; Words of a condition or definition that were read as something else: another word is gone or
; misspelt. After a tab they can be read as a line of a recipe in right code too, in pairs.
((word) @misread
  (#any-of? @misread "ifdef" "ifndef" "ifeq" "ifneq" "endif" "define" "endef"))
((recipe_line (shell_text) @_line) @misread.open
  (#match? @_line "^(ifn?def|ifn?eq)[ \t(]"))
((recipe_line (shell_text) @_line) @misread.close
  (#match? @_line "^endif[ \t]*(#|$)"))
; A line that ends with a backslash takes a line of a conflict in.
([(text) (shell_text)] @misread
  (#match? @misread "\n(<<<<<<<|=======|>>>>>>>)( |\n|$)"))
