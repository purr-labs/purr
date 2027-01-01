; The captures are in docs/language-support.md.

(mixin_statement (identifier) @name (block) @body) @block.function
(function_statement (identifier) @name (block) @body) @block.function
(include_statement (block) @body) @block.callback

(if_statement (block) @body) @block.if
(if_statement (else_if_clause (block) @body) @block.else) @else.in
(if_statement (else_clause (block) @body) @block.else) @else.in
(each_statement (block) @body) @block.loop
(for_statement (block) @body) @block.loop
(while_statement (block) @body) @block.loop
