; JavaScript's own, after ecmascript.scm.

(field_definition
  property: (_) @name
  value: [
    (arrow_function "=>" @open body: (_) @body)
    (function_expression body: (_) @body)
    (generator_function body: (_) @body)
  ]) @block.method
