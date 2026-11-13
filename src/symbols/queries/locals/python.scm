; Provenance:
; - Upstream grammar repository: https://github.com/tree-sitter/tree-sitter-python
;   Commit: 26855eabccb19c6abf499fbc5b8dc7cc9ab8bc64 (License: MIT; no upstream queries/locals.scm)
;   Copyright (c) 2016 Max Brunsfeld
; - nvim-treesitter: https://github.com/nvim-treesitter/nvim-treesitter
;   Commit: 0195cd62fa89950f34c0e0d648ea7897ab85d4d3 (vendor/nvim-treesitter/python.scm, License: Apache-2.0)
;   Copyright (c) 2020-2026 nvim-treesitter contributors
; Modified by Purr (overlay concatenated after vendor/nvim-treesitter/python.scm) for web-tree-sitter 0.27.1 scope and binding resolution.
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
  (class_definition)
  (function_definition)
  (lambda)
  (generator_expression)
  (type_alias_statement)
] @local.scope

; Definitions (value)
; -------------------

(function_definition
  name: (identifier) @local.definition.value)

(lambda_parameters
  (identifier) @local.definition.value)

(lambda_parameters
  (list_splat_pattern
    (identifier) @local.definition.value))

(lambda_parameters
  (dictionary_splat_pattern
    (identifier) @local.definition.value))

(default_parameter
  name: (identifier) @local.definition.value)

(typed_parameter
  (identifier) @local.definition.value)

(typed_parameter
  (list_splat_pattern
    (identifier) @local.definition.value))

(typed_parameter
  (dictionary_splat_pattern
    (identifier) @local.definition.value))

(typed_default_parameter
  name: (identifier) @local.definition.value)

(assignment
  left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value)

(augmented_assignment
  left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value)

(for_statement
  left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value)

(for_in_clause
  left: [(identifier) (pattern_list) (tuple_pattern) (list_pattern)] @local.definition.value)

(pattern_list
  (identifier) @local.definition.value)

(tuple_pattern
  (identifier) @local.definition.value)

(list_pattern
  (identifier) @local.definition.value)

(list_splat_pattern
  (identifier) @local.definition.value)

(dictionary_splat_pattern
  (identifier) @local.definition.value)

(as_pattern
  alias: (as_pattern_target
    (identifier) @local.definition.value))

(case_pattern
  (dotted_name
    .
    (identifier) @local.definition.value
    .))

(keyword_pattern
  (dotted_name
    .
    (identifier) @local.definition.value
    .))

(case_pattern
  (as_pattern
    (identifier) @local.definition.value))

(case_pattern
  (splat_pattern
    (identifier) @local.definition.value))

(dict_pattern
  (splat_pattern
    (identifier) @local.definition.value))

(import_statement
  name: (dotted_name
    .
    (identifier) @local.definition.value))

(aliased_import
  alias: (identifier) @local.definition.value)

(import_from_statement
  name: (dotted_name
    .
    (identifier) @local.definition.value
    .))

; Definitions (hoisted)
; ---------------------

(named_expression
  name: (identifier) @local.definition.hoisted)

; Definitions (both value and type)
; ---------------------------------

(type_alias_statement
  left: (type
    (identifier) @local.definition.both))

(type_alias_statement
  left: (type
    (generic_type
      (identifier) @local.definition.both
      (type_parameter
        (type
          [
            (identifier) @local.definition.both
            (splat_type (identifier) @local.definition.both)
            (constrained_type . (type (identifier) @local.definition.both))
          ])))))

(function_definition
  type_parameters: (type_parameter
    (type
      [
        (identifier) @local.definition.both
        (splat_type (identifier) @local.definition.both)
        (constrained_type . (type (identifier) @local.definition.both))
      ])))

(class_definition
  type_parameters: (type_parameter
    (type
      [
        (identifier) @local.definition.both
        (splat_type (identifier) @local.definition.both)
        (constrained_type . (type (identifier) @local.definition.both))
      ])))

(class_definition
  name: (identifier) @local.definition.both)
