(function_declaration
  name: (identifier) @name) @definition.function

(function_signature
  name: (identifier) @name) @definition.function

(generator_function_declaration
  name: (identifier) @name) @definition.function

(class_declaration
  name: (type_identifier) @name) @definition.class

(abstract_class_declaration
  name: (type_identifier) @name) @definition.class

(interface_declaration
  name: (type_identifier) @name) @definition.interface

(type_alias_declaration
  name: (type_identifier) @name) @definition.type

(enum_declaration
  name: (identifier) @name) @definition.enum

(enum_body
  name: [(property_identifier) (string) (number)] @name @definition.enumMember)

(enum_assignment
  name: [(property_identifier) (string) (number)] @name) @definition.enumMember

(internal_module
  name: [(identifier) (nested_identifier)] @name) @definition.namespace

(module
  name: [(identifier) (nested_identifier) (string)] @name) @definition.module

(method_definition
  name: [(property_identifier) (private_property_identifier) (string) (number)] @name) @definition.method

(method_definition
  name: (property_identifier) @_ctor
  (#eq? @_ctor "constructor")
  parameters: (formal_parameters
    [
      (required_parameter
        [(accessibility_modifier) (override_modifier) "readonly"]
        pattern: (identifier) @name
        (#set! outline.partial)) @definition.field
      (optional_parameter
        [(accessibility_modifier) (override_modifier) "readonly"]
        pattern: (identifier) @name
        (#set! outline.partial)) @definition.field
    ]))

(abstract_method_signature
  name: [(property_identifier) (private_property_identifier) (string) (number)] @name) @definition.method

(method_signature
  name: [(property_identifier) (string) (number)] @name) @definition.method

(property_signature
  name: [
    (property_identifier) @name
    (string) @name
    (number) @name
    (computed_property_name [(string) (number)] @name)
  ]
  type: (type_annotation (function_type))) @definition.property

(class_body
  (property_signature
    name: [
      (property_identifier) @name
      (string) @name
      (number) @name
      (computed_property_name [(string) (number)] @name)
    ]) @definition.field)

(public_field_definition
  name: [
    (property_identifier) @name
    (private_property_identifier) @name
    (string) @name
    (number) @name
    (computed_property_name [(string) (number)] @name)
  ]
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.property

(public_field_definition
  name: [
    (property_identifier) @name
    (private_property_identifier) @name
    (string) @name
    (number) @name
    (computed_property_name [(string) (number)] @name)
  ]) @definition.field

(pair
  key: [(property_identifier) (string) (number)] @name
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.property

(variable_declarator
  name: (identifier) @name
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function

(variable_declarator
  name: (identifier) @name
  value: (call_expression
    function: [
      ((identifier) @_wrap (#match? @_wrap "^(memo|forwardRef)$"))
      (member_expression
        property: (property_identifier) @_wrap
        (#match? @_wrap "^(memo|forwardRef)$"))
    ]
    arguments: (arguments
      .
      [(arrow_function) (function_expression)]))) @definition.function

(program
  [
    (lexical_declaration
      (variable_declarator
        name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
    (variable_declaration
      (variable_declarator
        name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
    (ambient_declaration
      [
        (lexical_declaration
          (variable_declarator
            name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
        (variable_declaration
          (variable_declarator
            name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
      ])
    (export_statement
      declaration: [
        (lexical_declaration
          (variable_declarator
            name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
        (variable_declaration
          (variable_declarator
            name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
        (ambient_declaration
          [
            (lexical_declaration
              (variable_declarator
                name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
            (variable_declaration
              (variable_declarator
                name: [(identifier) @name (object_pattern) @name.pattern (array_pattern) @name.pattern]) @definition.constant)
          ])
      ])
  ])

(assignment_expression
  left: (identifier) @name
  right: [(arrow_function) (function_expression) (generator_function)]) @definition.function

(export_statement
  "default" @name
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function

(export_statement
  "default" @name
  value: (class)) @definition.class

(call_expression
  function: (identifier) @_fn
  (#match? @_fn "^(describe|it|test|suite|beforeEach|afterEach|beforeAll|afterAll)$")
  arguments: (arguments
    .
    [(string) (template_string)] @name)) @definition.test

(call_expression
  function: (member_expression
    object: (identifier) @_fn
    property: (property_identifier) @_mod
    (#match? @_fn "^(describe|it|test|suite|beforeEach|afterEach|beforeAll|afterAll)$")
    (#match? @_mod "^(only|skip|todo|concurrent|serial)$"))
  arguments: (arguments
    .
    [(string) (template_string)] @name)) @definition.test

(call_expression
  function: (call_expression
    function: (member_expression
      object: (identifier) @_fn
      property: (property_identifier) @_each
      (#match? @_fn "^(describe|it|test|suite)$")
      (#eq? @_each "each")))
  arguments: (arguments
    .
    [(string) (template_string)] @name)) @definition.test

(call_expression
  function: (call_expression
    function: (member_expression
      object: (member_expression
        object: (identifier) @_fn
        property: (property_identifier) @_mod)
      property: (property_identifier) @_each
      (#match? @_fn "^(describe|it|test|suite)$")
      (#match? @_mod "^(only|skip)$")
      (#eq? @_each "each")))
  arguments: (arguments
    .
    [(string) (template_string)] @name)) @definition.test

(export_statement "export" @modifier)
(export_statement "default" @modifier declaration: (_))
(ambient_declaration "declare" @modifier)
(accessibility_modifier) @modifier
(public_field_definition "declare" @modifier)
(method_definition "static" @static)
(public_field_definition "static" @static)

(public_field_definition
  value: (identifier) @initializer) @initializer.owner

(method_definition
  name: (property_identifier) @_ctor
  (#eq? @_ctor "constructor")
  parameters: (formal_parameters
    [
      (required_parameter
        [(accessibility_modifier) (override_modifier) "readonly"]
        value: (identifier) @initializer) @initializer.owner
      (optional_parameter
        [(accessibility_modifier) (override_modifier) "readonly"]
        value: (identifier) @initializer) @initializer.owner
    ])) @initializer.ctor

[
  (class_declaration
    (class_heritage
      (extends_clause
        value: (_) @inherits)))
  (abstract_class_declaration
    (class_heritage
      (extends_clause
        value: (_) @inherits)))
  (class
    (class_heritage
      (extends_clause
        value: (_) @inherits)))
] @inherits.owner

(program
  (import_statement
    (import_clause
      (identifier) @import.default)
    source: (string) @import.source))

(program
  (import_statement
    (import_clause
      (namespace_import
        (identifier) @import.namespace))
    source: (string) @import.source))

(program
  (import_statement
    (import_clause
      (named_imports
        (import_specifier
          name: [(identifier) (string)] @import.name
          alias: [(identifier) (string)]? @import.alias)))
    source: (string) @import.source))

(program
  (export_statement
    (export_clause
      (export_specifier
        name: [(identifier) (string)] @export.name
        alias: [(identifier) (string)]? @export.alias))
    source: (string) @export.source))

(program
  (export_statement
    (namespace_export
      [(identifier) (string)] @export.namespace)
    source: (string) @export.source))

(program
  (export_statement
    "*" @export.star
    ! declaration
    source: (string) @export.source))
