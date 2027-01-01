; The captures are in docs/language-support.md. The grammar knows no `IF`, no loops but `WHILE` and no
; `EXCEPTION`: each is an error, and the function it is in has no blocks.

(create_function
  (object_reference) @name
  (function_body (dollar_quote) @open (dollar_quote) @close) @body) @block.function
(create_function
  (object_reference) @name
  (function_body . (keyword_begin) @open (keyword_end) @close .) @body) @block.function
(create_function
  (object_reference) @name
  (function_body (keyword_as) . (keyword_begin) @open (keyword_end) @close .) @body) @block.function
(create_function
  (object_reference) @name (function_body (keyword_as) @open . (literal) @body)) @block.function
(create_procedure
  (object_reference) @name
  (procedure_body (dollar_quote) @open (dollar_quote) @close) @body) @block.function
(create_procedure
  (object_reference) @name
  (procedure_body . (keyword_begin) @open (keyword_end) @close .) @body) @block.function
(create_procedure
  (object_reference) @name
  (procedure_body (keyword_as) . (keyword_begin) @open (keyword_end) @close .) @body) @block.function
(create_procedure
  (object_reference) @name (procedure_body (keyword_as) @open . (literal) @body)) @block.function

(while_statement (keyword_begin) @open (keyword_end) @close) @block.loop @body
(case (keyword_case) @open (keyword_end) @close) @block.switch @body

(create_table (column_definitions "(" @open ")" @close) @body) @block.entry
(create_type (enum_elements "(" @open ")" @close) @body) @block.entry
(insert (keyword_values) @open . (list)) @block.entry @body

(create_table (keyword_as) @open . (create_query) @body) @block.block
(create_view (keyword_as) @open . (create_query) @body) @block.block
(create_materialized_view (keyword_as) @open . (create_query) @body) @block.block
; A name alone says what the rows are, as that of a view does.
(cte "(" @open (statement) @body ")" @close) @block.block

(list "(" @open ")" @close) @block.array @body
(subquery "(" @open ")" @close) @block.scope @body
(block (keyword_begin) @open (keyword_end) @close) @block.scope @body
(transaction (keyword_begin) @open (keyword_commit) @close) @block.scope @body
(transaction (keyword_begin) @open (keyword_rollback) @close) @block.scope @body
