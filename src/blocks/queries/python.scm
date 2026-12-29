; @block.<kind> is the node the block starts at, @body its body. Of two patterns with the same
; body, the one that starts first wins, then the one written later. A `block` with nothing in it is
; a body that is missing, which the grammar does not count as an error.

(function_definition name: (_) @name body: (block . (_)) @body) @block.function
(class_definition
  body: (block (function_definition name: (_) @name body: (block . (_)) @body) @block.method))
(class_definition
  body: (block
    (decorated_definition
      definition: (function_definition name: (_) @name body: (block . (_)) @body) @block.method)))
(lambda body: (_) @body) @block.callback

(class_definition body: (block . (_)) @body) @block.class

; @else.in is the statement whose branches an else is one of.
(if_statement consequence: (block . (_)) @body) @block.if
(if_statement
  alternative: (elif_clause consequence: (block . (_)) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause body: (block . (_)) @body) @block.else) @else.in

(for_statement body: (block . (_)) @body) @block.loop
(while_statement body: (block . (_)) @body) @block.loop
(for_statement
  alternative: (else_clause body: (block . (_)) @body) @block.else) @else.in
(while_statement
  alternative: (else_clause body: (block . (_)) @body) @block.else) @else.in

(try_statement body: (block . (_)) @body) @block.try
(try_statement
  (else_clause body: (block . (_)) @body) @block.else) @else.in
(except_clause (block . (_)) @body) @block.catch
(finally_clause (block . (_)) @body) @block.finally

(match_statement body: (block . (_)) @body) @block.switch
(case_clause consequence: (block . (_)) @body) @block.case

(dictionary) @block.object @body
(set) @block.object @body
(list) @block.array @body
