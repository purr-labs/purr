(stylesheet
  (declaration
    (property_name) @name
    (#match? @name "^\\$")) @definition.constant)

(mixin_statement
  name: (identifier) @name) @definition.function

(function_statement
  name: (identifier) @name) @definition.function

(rule_set
  (selectors) @name) @definition.selector

(media_statement
  (block) @outline.body) @definition.section

(supports_statement
  (block) @outline.body) @definition.section

(keyframes_statement
  (keyframe_block_list) @outline.body) @definition.section
