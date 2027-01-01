; The captures are in docs/language-support.md. A `block` with nothing in it is a body that is
; missing, which the grammar does not count as an error.

(function_definition name: (_) @name ":" @open body: (block . (_)) @body) @block.function
(class_definition
  body: (block (function_definition name: (_) @name ":" @open body: (block . (_)) @body) @block.method))
(class_definition
  body: (block
    (decorated_definition
      definition: (function_definition name: (_) @name ":" @open body: (block . (_)) @body) @block.method)))
(lambda ":" @open body: (_) @body) @block.callback

(class_definition ":" @open body: (block . (_)) @body) @block.class

; @else.in is the statement whose branches an else is one of.
(if_statement ":" @open consequence: (block . (_)) @body) @block.if
(if_statement
  alternative: (elif_clause ":" @open consequence: (block . (_)) @body) @block.else) @else.in
(if_statement
  alternative: (else_clause ":" @open body: (block . (_)) @body) @block.else) @else.in

(for_statement ":" @open body: (block . (_)) @body) @block.loop
(while_statement ":" @open body: (block . (_)) @body) @block.loop
(for_statement
  alternative: (else_clause ":" @open body: (block . (_)) @body) @block.else) @else.in
(while_statement
  alternative: (else_clause ":" @open body: (block . (_)) @body) @block.else) @else.in

(with_statement ":" @open body: (block . (_)) @body) @block.block

(try_statement ":" @open body: (block . (_)) @body) @block.try
(try_statement
  (else_clause ":" @open body: (block . (_)) @body) @block.else) @else.in
(except_clause ":" @open (block . (_)) @body) @block.catch
(finally_clause ":" @open (block . (_)) @body) @block.finally

(match_statement ":" @open body: (block . (_)) @body) @block.switch
(case_clause ":" @open consequence: (block . (_)) @body) @block.case

(dictionary) @block.object @body
(set) @block.object @body
(list) @block.array @body
