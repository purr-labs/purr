; The captures are in docs/language-support.md. This is for C and C++ alike; c.scm or cpp.scm follows.
;
; The grammars see no macro for what it is, and read `FOREACH(a, b) {` as several other things. Of
; patterns that start at the same place the later one wins, so what was misread is put right after
; the patterns it got to, and is silent where that can't be done.

; Braces that nothing else here claims are a block of their own.
(compound_statement) @block.scope @body

; A macro over several lines.
(preproc_function_def parameters: (_) @open value: (_) @body) @block.block
(preproc_def name: (_) @open value: (_) @body) @block.block

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_statement consequence: (_) @body) @block.if
(if_statement alternative: (else_clause (compound_statement) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause (if_statement consequence: (_) @body)) @block.else) @else.in
; With a directive before the braces, as in `#ifdef A if (a) #else if (b) #endif {`, they can be those
; of another one too.
(if_statement
  condition: (_) . (ERROR [(preproc_directive) "#endif" "#else" "#if" "#ifdef" "#ifndef"]) . consequence: (_) @body) @block.if.silent
(if_statement
  alternative: (else_clause
    (if_statement
      condition: (_) . (ERROR [(preproc_directive) "#endif" "#else" "#if" "#ifdef" "#ifndef"]) . consequence: (_) @body)) @block.else.silent)
  @else.in

(for_statement body: (compound_statement) @body) @block.loop
(while_statement body: (compound_statement) @body) @block.loop
(do_statement body: (compound_statement) @body) @block.loop
; A labelled one starts at its label.
(labeled_statement
  [
    (for_statement body: (compound_statement) @body)
    (while_statement body: (compound_statement) @body)
    (do_statement body: (compound_statement) @body)
  ]) @block.loop
(labeled_statement (compound_statement) @body) @block.block

(switch_statement body: (compound_statement) @body) @block.switch
; The first ends with its last statement, the second with the braces that are all of it.
(case_statement ":" @open (_)) @block.case @body
(case_statement
  ":" . (comment)* . (compound_statement "{" @open "}" @close) .) @block.case @body
; A directive ends the statements the grammar gives a case, and so does what it can't read among them:
; `DBG(a) else b();` is a declaration to it. Where the case ends is then not known. With a case of its
; own in the directive, it is.
((case_statement ":" @open (_)) @block.case.silent @body
  . (comment)*
  . [
    (preproc_if) (preproc_ifdef) (preproc_call) (declaration) (type_definition)
    (function_definition) (expression_statement) (compound_statement) (labeled_statement)
    (if_statement) (switch_statement) (for_statement) (while_statement) (do_statement)
    (break_statement) (continue_statement) (goto_statement) (return_statement)
  ])
((case_statement ":" @open (_)) @block.case @body
  . (comment)*
  . [
    (preproc_if condition: (_) . (case_statement))
    (preproc_ifdef name: (_) . (case_statement))
  ])

(seh_try_statement body: (compound_statement) @body) @block.try
(seh_except_clause body: (compound_statement) @body) @block.catch
(seh_finally_clause body: (compound_statement) @body) @block.finally

(struct_specifier body: (field_declaration_list) @body) @block.class
(union_specifier body: (field_declaration_list) @body) @block.class
(enum_specifier body: (enumerator_list) @body) @block.class
(linkage_specification body: (declaration_list) @body) @block.namespace

(initializer_list) @block.array @body
(initializer_list . (initializer_pair)) @block.object @body

; Directives can cross the braces of the code between them, and then some are in no `preproc_if`.
"#if" @directive.if.silent
["#ifdef" "#ifndef"] @directive.if.silent
["#elif" "#elifdef" "#elifndef" "#else"] @directive.else
"#endif" @directive.if.end
((preproc_directive) @directive.else (#match? @directive.else "^#[ \t]*el"))
((preproc_directive) @directive.if.end (#match? @directive.if.end "^#[ \t]*endif"))
; The same with their conditions, without which an opener would say nothing.
(preproc_if "#if" @directive.if condition: (_) @head)
(preproc_ifdef ["#ifdef" "#ifndef"] @directive.if name: (_) @head)
(ERROR ["#if" "#ifdef" "#ifndef"] @directive.if . (identifier) @head)
(preproc_elif "#elif" @directive.else condition: (_) @head)
(preproc_elifdef ["#elifdef" "#elifndef"] @directive.else name: (_) @head)
; An include guard says nothing about the code in it.
((preproc_ifdef
    "#ifndef" @directive.if.silent name: (_) @_guard . (comment)* . (preproc_def name: (_) @_name))
  (#eq? @_guard @_name))
((preproc_if
    "#if" @directive.if.silent
    condition: (unary_expression "!" argument: (preproc_defined (identifier) @_guard))
    . (comment)* . (preproc_def name: (_) @_name))
  (#eq? @_guard @_name))

; Statements given to a macro: `FOREACH(a, b) {`. Any other name could be a misspelt keyword.
((expression_statement (call_expression function: (identifier) @_macro) (MISSING ";")) @block.block
  . (compound_statement) @body
  (#match? @_macro "^[A-Z][A-Z0-9_]*$|[Ff][Oo][Rr]_?[Ee][Aa][Cc][Hh]"))
; An `else` whose `if` is on the other side of a directive, and cannot be found.
((expression_statement (identifier) @_else (MISSING ";")) @block.else
  . (compound_statement) @body
  (#eq? @_else "else"))

; Conflict markers, which cost the grammar no more than a few operators.
((ERROR) @misread (#match? @misread "^(<<<<<<<|=======|>>>>>>>)"))
