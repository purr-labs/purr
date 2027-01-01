; TypeScript's own, after ecmascript.scm.

(abstract_class_declaration body: (class_body) @body) @block.class
(interface_declaration body: (interface_body) @body) @block.class
(enum_declaration body: (enum_body) @body) @block.class
(object_type) @block.class @body
(public_field_definition
  name: (_) @name
  value: [
    (arrow_function "=>" @open body: (_) @body)
    (function_expression body: (_) @body)
    (generator_function body: (_) @body)
  ]) @block.method

(internal_module body: (statement_block) @body) @block.namespace
(module body: (statement_block) @body) @block.namespace
