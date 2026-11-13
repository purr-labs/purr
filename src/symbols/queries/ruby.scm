(module
  name: [(constant) (scope_resolution)] @name) @definition.module

(class
  name: [(constant) (scope_resolution)] @name) @definition.class

(assignment
  left: (constant) @name) @definition.constant

(call
  method: (identifier) @_attr
  (#match? @_attr "^attr_(reader|writer|accessor)$")
  arguments: (argument_list
    [(simple_symbol) (string)] @name)) @definition.field

(class
  body: (body_statement
    (assignment
      left: (class_variable) @name) @definition.field))

(method
  name: [(identifier) (constant) (operator) (setter)] @name) @definition.method

(singleton_method
  name: [(identifier) (constant) (operator) (setter)] @name) @definition.method
