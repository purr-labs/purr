(class_definition
  name: (identifier) @name
  superclasses: (argument_list
    (identifier) @_base
    (#match? @_base "^(Enum|IntEnum|StrEnum|Flag|IntFlag)$"))) @definition.enum

(class_definition
  name: (identifier) @name) @definition.class

(class_definition
  superclasses: (argument_list
    (identifier) @_base
    (#match? @_base "^(Enum|IntEnum|StrEnum|Flag|IntFlag)$"))
  body: (block
    (assignment
      left: (identifier) @name) @definition.enumMember))

(class_definition
  body: (block
    (assignment
      left: (identifier) @name) @definition.field))

(class_definition
  body: (block
    (assignment
      right: (identifier) @initializer) @initializer.owner))

(function_definition
  name: (identifier) @name
  (#set! outline.methodLike)) @definition.function

(module
  (assignment
    left: [(identifier) @name (pattern_list) @name.pattern (tuple_pattern) @name.pattern]) @definition.constant)

(class_definition
  superclasses: (argument_list
    (_) @inherits)) @inherits.owner

(module
  [
    (import_statement
      name: (dotted_name) @import.dotted)
    (import_statement
      name: (aliased_import
        name: (dotted_name) @import.source
        alias: (identifier) @import.namespace))
    (import_from_statement
      module_name: [(dotted_name) (relative_import)] @import.source
      name: (dotted_name) @import.name)
    (import_from_statement
      module_name: [(dotted_name) (relative_import)] @import.source
      name: (aliased_import
        name: (dotted_name) @import.name
        alias: (identifier) @import.alias))
  ])
