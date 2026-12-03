; Provenance:
; - Upstream grammar repository: https://github.com/tree-sitter/tree-sitter-javascript
;   Commit: 58404d8cf191d69f2674a8fd507bd5776f46cb11 (vendor/tree-sitter-javascript/javascript.scm, License: MIT)
;   Copyright (c) 2014 Max Brunsfeld
; - nvim-treesitter: https://github.com/nvim-treesitter/nvim-treesitter
;   Commit: d3b72927d068ca6d30a7e2abf2eea660a14414a9 (vendor/nvim-treesitter/ecma.scm,
;   vendor/nvim-treesitter/javascript.scm, License: Apache-2.0)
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
  (generator_function_declaration)
  (generator_function)
  (switch_body)
  (class_declaration)
  (class)
  (class_static_block)
] @local.scope

; Definitions (value)
; -------------------

(lexical_declaration
  (variable_declarator
    name: [(identifier) (object_pattern) (array_pattern)] @local.definition.value))

(using_declaration
  (variable_declarator
    name: [(identifier) (object_pattern) (array_pattern)] @local.definition.value))

(for_in_statement
  ["const" "let" "using"]
  left: [(identifier) (object_pattern) (array_pattern)] @local.definition.value)

(formal_parameters
  [(identifier) (object_pattern) (array_pattern) (rest_pattern) (assignment_pattern)] @local.definition.value)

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

; Definitions (hoisted)
; ---------------------

(variable_declaration
  (variable_declarator
    name: [(identifier) (object_pattern) (array_pattern)] @local.definition.hoisted))

(for_in_statement
  "var"
  left: [(identifier) (object_pattern) (array_pattern)] @local.definition.hoisted)

; Definitions (both value and type)
; ---------------------------------

(class_declaration
  name: (identifier) @local.definition.both)

(class
  name: (identifier) @local.definition.both)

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
  (this)
  (super)
  (private_property_identifier)
] @local.reference
