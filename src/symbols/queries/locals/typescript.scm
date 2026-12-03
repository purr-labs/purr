; Provenance:
; - Upstream grammar repository: https://github.com/tree-sitter/tree-sitter-typescript
;   Commit: 75b3874edb2dc714fb1fd77a32013d0f8699989f (vendor/tree-sitter-typescript/typescript.scm, License: MIT)
;   Copyright (c) 2017 Max Brunsfeld
; - Upstream base grammar repository: https://github.com/tree-sitter/tree-sitter-javascript
;   Commit: 58404d8cf191d69f2674a8fd507bd5776f46cb11 (vendor/tree-sitter-javascript/javascript.scm, License: MIT)
;   Copyright (c) 2014 Max Brunsfeld
; - nvim-treesitter: https://github.com/nvim-treesitter/nvim-treesitter
;   Commit: d3b72927d068ca6d30a7e2abf2eea660a14414a9 (vendor/nvim-treesitter/ecma.scm,
;   vendor/nvim-treesitter/typescript.scm, License: Apache-2.0)
;   Copyright (c) 2020-2026 nvim-treesitter contributors
; Modified by Purr (overlay concatenated after vendor queries) for web-tree-sitter 0.27.1 scope and binding resolution.
;
; Licensed under the Apache License, Version 2.0 and the MIT License:
; Permission is hereby granted, free of charge, to any person obtaining a copy
; of this software and associated documentation files (the "Software"), to deal
; in the Software without restriction, including without limitation the rights
; to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
; copies of the Software, and to permit persons to whom the Software is
; furnished to do so, subject to the following conditions:
; The above copyright notice and this permission notice shall be included in all
; copies or substantial portions of the Software.

; Additional Scopes
; -----------------

[
  (program)
  (function_signature)
  (generator_function_declaration)
  (generator_function)
  (method_signature)
  (abstract_method_signature)
  (call_signature)
  (construct_signature)
  (function_type)
  (constructor_type)
  (switch_body)
  (class_declaration)
  (abstract_class_declaration)
  (class)
  (class_static_block)
  (interface_declaration)
  (type_alias_declaration)
  (enum_declaration)
  (enum_body)
  (internal_module)
  (module)
  (conditional_type)
  (index_signature)
  (object_type)
] @local.scope

; Definitions (value)
; -------------------

(lexical_declaration
  (variable_declarator
    name: [(identifier) (object_pattern) (array_pattern)] @local.definition.value))

(assignment_expression
  "using"
  left: (identifier) @local.definition.value)

(sequence_expression
  (assignment_expression "using")
  (assignment_expression
    left: (identifier) @local.definition.value))

(for_in_statement
  ["const" "let"]
  left: [(identifier) (object_pattern) (array_pattern)] @local.definition.value)

(formal_parameters
  [
    (required_parameter
      pattern: [(identifier) (object_pattern) (array_pattern) (rest_pattern)] @local.definition.value)
    (optional_parameter
      pattern: [(identifier) (object_pattern) (array_pattern) (rest_pattern)] @local.definition.value)
  ])

(catch_clause
  parameter: [(identifier) (object_pattern) (array_pattern)] @local.definition.value)

(shorthand_property_identifier_pattern) @local.definition.value

(object_assignment_pattern
  left: [(shorthand_property_identifier_pattern) (identifier)] @local.definition.value)

(pair_pattern
  value: (identifier) @local.definition.value)

(assignment_pattern
  left: (identifier) @local.definition.value)

(array_pattern
  (identifier) @local.definition.value)

(rest_pattern
  (identifier) @local.definition.value)

(function_declaration
  name: (identifier) @local.definition.value)

(generator_function_declaration
  name: (identifier) @local.definition.value)

(function_expression
  name: (identifier) @local.definition.value)

(generator_function
  name: (identifier) @local.definition.value)

(function_signature
  name: (identifier) @local.definition.value)

(enum_body
  name: (property_identifier) @local.definition.value)

(enum_assignment
  name: (property_identifier) @local.definition.value)

; Definitions (hoisted)
; ---------------------

(variable_declaration
  (variable_declarator
    name: [(identifier) (object_pattern) (array_pattern)] @local.definition.hoisted))

(for_in_statement
  "var"
  left: [(identifier) (object_pattern) (array_pattern)] @local.definition.hoisted)

; Definitions (type)
; ------------------

(interface_declaration
  name: (type_identifier) @local.definition.type)

(type_alias_declaration
  name: (type_identifier) @local.definition.type)

(type_parameter
  name: (type_identifier) @local.definition.type)

(infer_type
  (type_identifier) @local.definition.type)

(mapped_type_clause
  name: (type_identifier) @local.definition.type)

(import_statement
  "type"
  (import_clause
    (identifier) @local.definition.type))

(import_statement
  "type"
  (import_clause
    (namespace_import
      (identifier) @local.definition.type)))

(import_statement
  "type"
  (import_clause
    (named_imports
      (import_specifier
        name: (identifier) @local.definition.type
        !alias))))

(import_statement
  "type"
  (import_clause
    (named_imports
      (import_specifier
        alias: (identifier) @local.definition.type))))

(import_specifier
  "type"
  name: (identifier) @local.definition.type
  !alias)

(import_specifier
  "type"
  alias: (identifier) @local.definition.type)

; Definitions (both value and type)
; ---------------------------------

(class_declaration
  name: (type_identifier) @local.definition.both)

(abstract_class_declaration
  name: (type_identifier) @local.definition.both)

(class
  name: (type_identifier) @local.definition.both)

(enum_declaration
  name: (identifier) @local.definition.both)

(internal_module
  name: [(identifier) (nested_identifier)] @local.definition.both)

(module
  name: [(identifier) (nested_identifier)] @local.definition.both)

(import_alias
  (identifier) @local.definition.both)

(import_require_clause
  (identifier) @local.definition.both)

(import_clause
  (identifier) @local.definition.both)

(import_specifier
  name: (identifier) @local.definition.both
  !alias)

(import_specifier
  alias: (identifier) @local.definition.both)

; Additional References
; ---------------------

[
  (type_identifier)
  (this)
  (super)
  (private_property_identifier)
] @local.reference
