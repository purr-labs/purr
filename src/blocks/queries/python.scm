; @block.<kind> is the node the block starts at, @body its body. Of two patterns with the same
; body, the one that starts first wins, then the one written later.

(function_definition name: (_) @name body: (block) @body) @block.function
(class_definition
  body: (block (function_definition name: (_) @name body: (block) @body) @block.method))
(class_definition
  body: (block
    (decorated_definition
      definition: (function_definition name: (_) @name body: (block) @body) @block.method)))
(lambda body: (_) @body) @block.callback

(class_definition body: (block) @body) @block.class

; An else follows the last of the branches captured for it.
(if_statement consequence: (block) @body) @block.if
(if_statement
  consequence: (block) @else.of
  alternative: (elif_clause consequence: (block) @body) @block.else)
(if_statement
  alternative: (elif_clause consequence: (block) @else.of)
  alternative: (elif_clause consequence: (block) @body) @block.else)
(if_statement
  consequence: (block) @else.of
  alternative: (else_clause body: (block) @body) @block.else)
(if_statement
  alternative: (elif_clause consequence: (block) @else.of)
  alternative: (else_clause body: (block) @body) @block.else)

(for_statement body: (block) @body) @block.loop
(while_statement body: (block) @body) @block.loop
(for_statement
  body: (block) @else.of
  alternative: (else_clause body: (block) @body) @block.else)
(while_statement
  body: (block) @else.of
  alternative: (else_clause body: (block) @body) @block.else)

(try_statement body: (block) @body) @block.try
(try_statement
  body: (block) @else.of
  (else_clause body: (block) @body) @block.else)
(except_clause (block) @body) @block.catch
(finally_clause (block) @body) @block.finally

(match_statement body: (block) @body) @block.switch
(case_clause consequence: (block) @body) @block.case

(dictionary) @block.object @body
(set) @block.object @body
(list) @block.array @body
