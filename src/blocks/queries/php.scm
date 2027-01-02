; The captures are in docs/language-support.md. The HTML around the code makes no blocks. Every
; statement that holds others can be written with `:` and a word, `if (…): … endif;`, as templates do.

; Braces that nothing else here claims are a block of their own.
(compound_statement) @block.scope @body

(function_definition name: (_) @name body: (compound_statement) @body) @block.function
(method_declaration name: (_) @name body: (compound_statement) @body) @block.method
; `public string $a { get { … } }`. With the anchors, a long list is not looked through once for each
; of its names.
(property_declaration
  (property_element name: (_) @name) . (comment)* . (property_hook_list) @body) @block.method
(property_hook body: (compound_statement) @body) @block.method
(property_hook "=>" @open body: (_) @body) @block.method
(anonymous_function body: (compound_statement) @body) @block.callback
(arrow_function "=>" @open body: (_) @body) @block.callback
(assignment_expression
  left: (_) @name right: (anonymous_function body: (compound_statement) @body)) @block.function
(assignment_expression
  left: (_) @name right: (arrow_function "=>" @open body: (_) @body)) @block.function

; A branch without braces is no block, but an `else` further on is the alternative to it too.
(if_statement body: (_) @body) @block.if
(if_statement alternative: (else_if_clause body: (_) @body) @block.else) @else.in
(if_statement alternative: (else_clause body: (compound_statement) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause body: (if_statement body: (_) @body)) @block.else) @else.in
; Of `if (…) if (…) { … } else { … }` the grammar gives the `else` to the first, so what one follows is
; not known after a body that can end in an `if`.
(if_statement
  body: [
    (if_statement)
    (foreach_statement
      [(if_statement) (foreach_statement) (for_statement) (while_statement)])
    (for_statement
      [(if_statement) (foreach_statement) (for_statement) (while_statement)])
    (while_statement
      [(if_statement) (foreach_statement) (for_statement) (while_statement)])
  ] @body) @block.if.silent
(if_statement
  alternative: (else_if_clause
    body: [
      (if_statement)
      (foreach_statement
        [(if_statement) (foreach_statement) (for_statement) (while_statement)])
      (for_statement
        [(if_statement) (foreach_statement) (for_statement) (while_statement)])
      (while_statement
        [(if_statement) (foreach_statement) (for_statement) (while_statement)])
    ] @body) @block.else.silent) @else.in
(if_statement
  alternative: (else_clause
    body: (if_statement
      body: [
        (if_statement)
        (foreach_statement
          [(if_statement) (foreach_statement) (for_statement) (while_statement)])
        (for_statement
          [(if_statement) (foreach_statement) (for_statement) (while_statement)])
        (while_statement
          [(if_statement) (foreach_statement) (for_statement) (while_statement)])
      ] @body)) @block.else.silent) @else.in
; With `:`, a branch ends at the word the next one starts with.
(if_statement
  body: (colon_block ":" @open) @body
  . [(comment) (text_interpolation)]*
  . alternative: [(else_if_clause "elseif" @close) (else_clause "else" @close)]) @block.if
(if_statement body: (colon_block ":" @open) @body
  . [(comment) (text_interpolation)]* . "endif" @close) @block.if
(if_statement
  alternative: (else_if_clause body: (colon_block ":" @open) @body) @block.else
  . [(comment) (text_interpolation)]*
  . alternative: [(else_if_clause "elseif" @close) (else_clause "else" @close)]) @else.in
(if_statement
  alternative: (else_if_clause body: (colon_block ":" @open) @body) @block.else
  . [(comment) (text_interpolation)]* . "endif" @close) @else.in
(if_statement
  alternative: (else_clause body: (colon_block ":" @open) @body) @block.else
  . [(comment) (text_interpolation)]* . "endif" @close) @else.in

(foreach_statement body: (compound_statement) @body) @block.loop
; With `:`, the statements up to `endfor` or `enddeclare` are in the same node, and can be braces.
((for_statement body: (compound_statement) @body .) @block.loop
  (#match? @block.loop "\\}$"))
(while_statement body: (compound_statement) @body) @block.loop
(do_statement body: (compound_statement) @body) @block.loop
(foreach_statement body: (colon_block ":" @open) @body "endforeach" @close) @block.loop
(for_statement ":" @open "endfor" @close) @block.loop @body
(while_statement body: (colon_block ":" @open) @body "endwhile" @close) @block.loop

(switch_statement body: (switch_block "{") @body) @block.switch
(switch_statement body: (switch_block ":" @open "endswitch" @close) @body) @block.switch
; The first ends with its last statement, the second with the braces that are all of it.
(case_statement [":" ";"] @open (_)) @block.case @body
(default_statement [":" ";"] @open (_)) @block.case @body
(case_statement
  ":" . (comment)* . (compound_statement "{" @open "}" @close) .) @block.case @body
(default_statement
  ":" . (comment)* . (compound_statement "{" @open "}" @close) .) @block.case @body
(match_expression body: (match_block) @body) @block.switch
(match_conditional_expression "=>" @open return_expression: (_) @body) @block.case
(match_default_expression "=>" @open return_expression: (_) @body) @block.case

(try_statement body: (compound_statement) @body) @block.try
(catch_clause body: (compound_statement) @body) @block.catch
(finally_clause body: (compound_statement) @body) @block.finally
((declare_statement (compound_statement) @body .) @block.block
  (#match? @block.block "\\}$"))
(declare_statement ":" @open "enddeclare" @close) @block.block @body

(class_declaration body: (declaration_list) @body) @block.class
(interface_declaration body: (declaration_list) @body) @block.class
(trait_declaration body: (declaration_list) @body) @block.class
(enum_declaration body: (enum_declaration_list) @body) @block.class
(anonymous_class body: (declaration_list) @body) @block.class
(namespace_definition body: (compound_statement) @body) @block.namespace

(array_creation_expression "[") @block.array @body
(array_creation_expression "(" @open ")" @close) @block.array @body

; Conflict markers in the HTML, or before the first `<?php`. In code they are errors.
((text) @misread (#match? @misread "(^|\n)(<<<<<<<|>>>>>>>)( |\r?\n|$)"))
