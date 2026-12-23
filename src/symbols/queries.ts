import "./scm.d.ts";
import { grammarForLanguage, type GrammarId } from "../highlight/policy.ts";

import bashQuery from "./queries/bash.scm" with { type: "text" };
import bloodQuery from "./queries/blood.scm" with { type: "text" };
import cQuery from "./queries/c.scm" with { type: "text" };
import cppQuery from "./queries/cpp.scm" with { type: "text" };
import csharpQuery from "./queries/csharp.scm" with { type: "text" };
import cssQuery from "./queries/css.scm" with { type: "text" };
import dockerfileQuery from "./queries/dockerfile.scm" with { type: "text" };
import goQuery from "./queries/go.scm" with { type: "text" };
import graphqlQuery from "./queries/graphql.scm" with { type: "text" };
import htmlQuery from "./queries/html.scm" with { type: "text" };
import iniQuery from "./queries/ini.scm" with { type: "text" };
import javaQuery from "./queries/java.scm" with { type: "text" };
import javascriptQuery from "./queries/javascript.scm" with { type: "text" };
import jsonQuery from "./queries/json.scm" with { type: "text" };
import kotlinQuery from "./queries/kotlin.scm" with { type: "text" };
import makeQuery from "./queries/make.scm" with { type: "text" };
import markdownQuery from "./queries/markdown.scm" with { type: "text" };
import phpQuery from "./queries/php.scm" with { type: "text" };
import pythonQuery from "./queries/python.scm" with { type: "text" };
import rubyQuery from "./queries/ruby.scm" with { type: "text" };
import rustQuery from "./queries/rust.scm" with { type: "text" };
import scssQuery from "./queries/scss.scm" with { type: "text" };
import sqlQuery from "./queries/sql.scm" with { type: "text" };
import swiftQuery from "./queries/swift.scm" with { type: "text" };
import tomlQuery from "./queries/toml.scm" with { type: "text" };
import typescriptQuery from "./queries/typescript.scm" with { type: "text" };
import xmlQuery from "./queries/xml.scm" with { type: "text" };
import yamlQuery from "./queries/yaml.scm" with { type: "text" };

export const OUTLINE_QUERIES: Record<GrammarId, string> = {
  bash: bashQuery,
  blood: bloodQuery,
  c: cQuery,
  cpp: cppQuery,
  csharp: csharpQuery,
  css: cssQuery,
  dockerfile: dockerfileQuery,
  go: goQuery,
  graphql: graphqlQuery,
  html: htmlQuery,
  ini: iniQuery,
  java: javaQuery,
  javascript: javascriptQuery,
  json: jsonQuery,
  kotlin: kotlinQuery,
  make: makeQuery,
  markdown: markdownQuery,
  markdown_inline: markdownQuery,
  php: phpQuery,
  php_only: phpQuery,
  python: pythonQuery,
  ruby: rubyQuery,
  rust: rustQuery,
  scss: scssQuery,
  sql: sqlQuery,
  swift: swiftQuery,
  toml: tomlQuery,
  tsx: typescriptQuery,
  typescript: typescriptQuery,
  xml: xmlQuery,
  yaml: yamlQuery,
};

export const outlineQueryForGrammar = (id: GrammarId): string | null =>
  Object.hasOwn(OUTLINE_QUERIES, id) ? (OUTLINE_QUERIES[id] ?? null) : null;

export const hasOutlineForLanguage = (language: string | null): boolean => {
  const id = grammarForLanguage(language);
  return id !== null && outlineQueryForGrammar(id) !== null;
};

export interface SingleChildWrapperRule {
  readonly parentTypes: Readonly<Record<string, true>>;
  readonly promoteParentType?: string;
  readonly forbidChildTypes?: Readonly<Record<string, true>>;
  readonly forbidParentToken?: string;
  readonly requireSingleChildOfType?: string;
  readonly requireChildType?: string;
}

export interface PatternBindingGrammarConfig {
  readonly containerTypes: Readonly<Record<string, true>>;
  readonly splatTypes: Readonly<Record<string, true>>;
  readonly pairType?: string;
  readonly assignmentTypes?: Readonly<Record<string, true>>;
  readonly leafTypes: Readonly<Record<string, true>>;
}

export interface InheritsGrammarConfig {
  readonly baseIdentifierTypes: Readonly<Record<string, true>>;
  readonly memberTypes: Readonly<Record<string, true>>;
  readonly propertyTypes: Readonly<Record<string, true>>;
}

export interface DeclaratorUnwrapConfig {
  readonly wrapperTypes: Readonly<Record<string, true>>;
  readonly functionDeclaratorType: string;
  readonly indirectionTypes: Readonly<Record<string, true>>;
  readonly leafTypes: Readonly<Record<string, true>>;
}

export interface ObjectLiteralGrammarConfig {
  readonly objectType: string;
  readonly spreadType: string;
  readonly shorthandType: string;
  readonly methodType: string;
  readonly pairType: string;
  readonly callType: string;
  readonly functionTypes: Readonly<Record<string, true>>;
  readonly keyIdentifierTypes: Readonly<Record<string, true>>;
  readonly numberType: string;
  readonly stringType: string;
  readonly templateStringType: string;
  readonly templateSubstitutionType: string;
  readonly computedPropertyType: string;
  readonly declaratorTypes: Readonly<Record<string, true>>;
  readonly constDeclarationType: string;
  readonly constKeywordToken: string;
}

export interface StageSplitterConfig {
  readonly instructionType: string;
  readonly ignoreType: string;
}

export interface OutlineGrammarConfig {
  readonly quoteStyle?: "js" | "yaml" | "toml" | "strip";
  readonly numberNodeType?: string;
  readonly stripLeadingColonNodeType?: string;
  readonly scopeSeparator?: string;
  readonly decoratorSiblingTypes?: Readonly<Record<string, true>>;
  readonly singleChildWrappers?: Readonly<Record<string, SingleChildWrapperRule>>;
  readonly outerWrappers?: Readonly<Record<string, true>>;
  readonly commaGuardedOuterWrappers?: Readonly<Record<string, Readonly<Record<string, true>>>>;
  readonly expressionStatementWrapperType?: string;
  readonly expressionStatementInnerTypes?: Readonly<Record<string, true>>;
  readonly unwrappedStatementParents?: Readonly<Record<string, true>>;
  readonly commaPartialDefTypes?: Readonly<Record<string, true>>;
  readonly chainedAssignmentType?: string;
  readonly multiArgCallType?: string;
  readonly transparentModuleWrappers?: Readonly<Record<string, true>>;
  readonly nonModuleScopeDefTypes?: Readonly<Record<string, true>>;
  readonly rootContainerChild?: { readonly childType: string; readonly rootType: string };
  readonly bodyNodeTypes?: Readonly<Record<string, true>>;
  readonly headerChildTypes?: Readonly<Record<string, true>>;
  readonly headerBeforeBodyToken?: Readonly<Record<string, true>>;
  readonly commentNodeType?: string;
  readonly patternBinding?: PatternBindingGrammarConfig;
  readonly inherits?: InheritsGrammarConfig;
  readonly declarator?: DeclaratorUnwrapConfig;
  readonly objectLiteral?: ObjectLiteralGrammarConfig;
  readonly stageSplitter?: StageSplitterConfig;
  readonly moduleBindings?: "esm" | "python";
  readonly nonInitializerIdentifiers?: Readonly<Record<string, true>>;
  readonly constructorMethodName?: string;
  readonly rejectClassBodyAttrInitializer?: boolean;
}

const JS_PATTERN_BINDING_CONFIG: PatternBindingGrammarConfig = {
  containerTypes: {
    object_pattern: true,
    array_pattern: true,
  },
  splatTypes: {
    rest_pattern: true,
  },
  pairType: "pair_pattern",
  assignmentTypes: {
    assignment_pattern: true,
    object_assignment_pattern: true,
  },
  leafTypes: {
    identifier: true,
    shorthand_property_identifier_pattern: true,
  },
};

const PYTHON_PATTERN_BINDING_CONFIG: PatternBindingGrammarConfig = {
  containerTypes: {
    pattern_list: true,
    tuple_pattern: true,
    list_pattern: true,
  },
  splatTypes: {
    list_splat_pattern: true,
  },
  leafTypes: {
    identifier: true,
  },
};

const JS_INHERITS_CONFIG: InheritsGrammarConfig = {
  baseIdentifierTypes: {
    identifier: true,
    type_identifier: true,
  },
  memberTypes: {
    member_expression: true,
    nested_identifier: true,
  },
  propertyTypes: {
    identifier: true,
    property_identifier: true,
    type_identifier: true,
  },
};

const PYTHON_INHERITS_CONFIG: InheritsGrammarConfig = {
  baseIdentifierTypes: {
    identifier: true,
  },
  memberTypes: {
    attribute: true,
  },
  propertyTypes: {
    identifier: true,
  },
};

const JS_NON_INITIALIZER_IDENTIFIERS: Readonly<Record<string, true>> = {
  true: true,
  false: true,
  null: true,
  undefined: true,
  this: true,
  super: true,
};

const PYTHON_NON_INITIALIZER_IDENTIFIERS: Readonly<Record<string, true>> = {
  None: true,
  True: true,
  False: true,
};

const JS_OBJECT_LITERAL_CONFIG: ObjectLiteralGrammarConfig = {
  objectType: "object",
  spreadType: "spread_element",
  shorthandType: "shorthand_property_identifier",
  methodType: "method_definition",
  pairType: "pair",
  callType: "call_expression",
  functionTypes: {
    arrow_function: true,
    function_expression: true,
    generator_function: true,
  },
  keyIdentifierTypes: {
    property_identifier: true,
    identifier: true,
    shorthand_property_identifier: true,
    private_property_identifier: true,
  },
  numberType: "number",
  stringType: "string",
  templateStringType: "template_string",
  templateSubstitutionType: "template_substitution",
  computedPropertyType: "computed_property_name",
  declaratorTypes: {
    variable_declarator: true,
    public_field_definition: true,
    field_definition: true,
  },
  constDeclarationType: "lexical_declaration",
  constKeywordToken: "const",
};

const C_DECLARATOR_CONFIG: DeclaratorUnwrapConfig = {
  wrapperTypes: {
    pointer_declarator: true,
    array_declarator: true,
    parenthesized_declarator: true,
    function_declarator: true,
    reference_declarator: true,
    init_declarator: true,
    attributed_declarator: true,
  },
  functionDeclaratorType: "function_declarator",
  indirectionTypes: {
    pointer_declarator: true,
    reference_declarator: true,
  },
  leafTypes: {
    field_identifier: true,
    identifier: true,
    namespace_identifier: true,
    type_identifier: true,
    qualified_identifier: true,
    destructor_name: true,
    operator_name: true,
  },
};

const JS_TS_GRAMMAR_CONFIG: OutlineGrammarConfig = {
  quoteStyle: "js",
  numberNodeType: "number",
  decoratorSiblingTypes: { decorator: true },
  singleChildWrappers: {
    variable_declarator: {
      parentTypes: {
        lexical_declaration: true,
        variable_declaration: true,
      },
    },
  },
  outerWrappers: {
    decorated_definition: true,
    ambient_declaration: true,
    export_statement: true,
  },
  expressionStatementWrapperType: "expression_statement",
  expressionStatementInnerTypes: {
    call_expression: true,
    assignment_expression: true,
  },
  unwrappedStatementParents: {
    lexical_declaration: true,
    variable_declaration: true,
    ambient_declaration: true,
    export_statement: true,
  },
  transparentModuleWrappers: {
    export_statement: true,
    ambient_declaration: true,
    decorated_definition: true,
    lexical_declaration: true,
    variable_declaration: true,
    expression_statement: true,
  },
  nonModuleScopeDefTypes: {
    shorthand_property_identifier: true,
    enum_assignment: true,
    enum_body: true,
  },
  bodyNodeTypes: {
    class_body: true,
    interface_body: true,
    enum_body: true,
    statement_block: true,
  },
  patternBinding: JS_PATTERN_BINDING_CONFIG,
  inherits: JS_INHERITS_CONFIG,
  objectLiteral: JS_OBJECT_LITERAL_CONFIG,
  moduleBindings: "esm",
  nonInitializerIdentifiers: JS_NON_INITIALIZER_IDENTIFIERS,
  constructorMethodName: "constructor",
};

const CSS_SCSS_GRAMMAR_CONFIG: OutlineGrammarConfig = {
  bodyNodeTypes: {
    block: true,
    keyframe_block_list: true,
  },
};

const PHP_GRAMMAR_CONFIG: OutlineGrammarConfig = {
  decoratorSiblingTypes: { attribute_list: true },
  singleChildWrappers: {
    property_element: {
      parentTypes: { property_declaration: true },
    },
    const_element: {
      parentTypes: { const_declaration: true },
    },
  },
  expressionStatementWrapperType: "expression_statement",
  expressionStatementInnerTypes: {
    function_call_expression: true,
  },
  unwrappedStatementParents: {
    property_declaration: true,
    const_declaration: true,
  },
  transparentModuleWrappers: {
    const_declaration: true,
    expression_statement: true,
  },
  bodyNodeTypes: {
    declaration_list: true,
    enum_declaration_list: true,
    compound_statement: true,
  },
};

export const OUTLINE_GRAMMAR_CONFIGS: Readonly<Record<string, OutlineGrammarConfig>> = {
  bash: {
    singleChildWrappers: {
      variable_assignment: {
        parentTypes: { declaration_command: true },
        forbidChildTypes: { word: true },
      },
    },
    unwrappedStatementParents: {
      declaration_command: true,
    },
    transparentModuleWrappers: {
      declaration_command: true,
    },
    bodyNodeTypes: { compound_statement: true },
  },
  c: {
    commaPartialDefTypes: {
      declaration: true,
      field_declaration: true,
    },
    bodyNodeTypes: {
      field_declaration_list: true,
      enumerator_list: true,
      compound_statement: true,
    },
    declarator: C_DECLARATOR_CONFIG,
  },
  cpp: {
    scopeSeparator: "::",
    commaGuardedOuterWrappers: {
      template_declaration: {
        declaration: true,
        field_declaration: true,
      },
    },
    unwrappedStatementParents: {
      template_declaration: true,
    },
    commaPartialDefTypes: {
      declaration: true,
      field_declaration: true,
    },
    transparentModuleWrappers: {
      template_declaration: true,
    },
    bodyNodeTypes: {
      field_declaration_list: true,
      declaration_list: true,
      enumerator_list: true,
      compound_statement: true,
    },
    declarator: C_DECLARATOR_CONFIG,
  },
  csharp: {
    decoratorSiblingTypes: { attribute_list: true },
    singleChildWrappers: {
      variable_declarator: {
        parentTypes: { variable_declaration: true },
        promoteParentType: "field_declaration",
      },
    },
    unwrappedStatementParents: {
      variable_declaration: true,
      field_declaration: true,
    },
    bodyNodeTypes: {
      declaration_list: true,
      enum_member_declaration_list: true,
      block: true,
    },
  },
  css: CSS_SCSS_GRAMMAR_CONFIG,
  dockerfile: {
    stageSplitter: {
      instructionType: "from_instruction",
      ignoreType: "comment",
    },
  },
  go: {
    singleChildWrappers: {
      const_spec: {
        parentTypes: { const_declaration: true },
        forbidParentToken: "(",
        requireSingleChildOfType: "identifier",
        requireChildType: "expression_list",
      },
      var_spec: {
        parentTypes: { var_declaration: true },
        forbidParentToken: "(",
        requireSingleChildOfType: "identifier",
      },
      type_spec: {
        parentTypes: { type_declaration: true },
        forbidParentToken: "(",
      },
      type_alias: {
        parentTypes: { type_declaration: true },
        forbidParentToken: "(",
      },
    },
    unwrappedStatementParents: {
      const_declaration: true,
      var_declaration: true,
      var_spec_list: true,
      type_declaration: true,
    },
    transparentModuleWrappers: {
      const_declaration: true,
      var_declaration: true,
      var_spec_list: true,
      type_declaration: true,
    },
    bodyNodeTypes: {
      field_declaration_list: true,
      block: true,
    },
  },
  graphql: {
    transparentModuleWrappers: {
      document: true,
      definition: true,
      type_system_definition: true,
      type_definition: true,
      type_system_extension: true,
      type_extension: true,
      executable_definition: true,
    },
    bodyNodeTypes: {
      fields_definition: true,
      input_fields_definition: true,
      enum_values_definition: true,
      selection_set: true,
    },
  },
  html: {
    headerChildTypes: {
      start_tag: true,
      self_closing_tag: true,
    },
  },
  ini: {
    headerChildTypes: {
      section_name: true,
    },
  },
  java: {
    singleChildWrappers: {
      variable_declarator: {
        parentTypes: {
          field_declaration: true,
          constant_declaration: true,
        },
      },
    },
    unwrappedStatementParents: {
      field_declaration: true,
      constant_declaration: true,
    },
    transparentModuleWrappers: {
      constant_declaration: true,
    },
    bodyNodeTypes: {
      class_body: true,
      interface_body: true,
      enum_body: true,
      constructor_body: true,
      block: true,
    },
  },
  javascript: JS_TS_GRAMMAR_CONFIG,
  json: {
    quoteStyle: "js",
    rootContainerChild: {
      childType: "object",
      rootType: "document",
    },
  },
  kotlin: {
    bodyNodeTypes: {
      class_body: true,
      enum_class_body: true,
      function_body: true,
    },
  },
  markdown: {
    headerChildTypes: {
      atx_heading: true,
      setext_heading: true,
    },
  },
  php: PHP_GRAMMAR_CONFIG,
  php_only: PHP_GRAMMAR_CONFIG,
  python: {
    outerWrappers: {
      decorated_definition: true,
    },
    unwrappedStatementParents: {
      decorated_definition: true,
    },
    chainedAssignmentType: "assignment",
    transparentModuleWrappers: {
      decorated_definition: true,
    },
    bodyNodeTypes: { block: true },
    headerBeforeBodyToken: { block: true },
    commentNodeType: "comment",
    patternBinding: PYTHON_PATTERN_BINDING_CONFIG,
    inherits: PYTHON_INHERITS_CONFIG,
    moduleBindings: "python",
    nonInitializerIdentifiers: PYTHON_NON_INITIALIZER_IDENTIFIERS,
    rejectClassBodyAttrInitializer: true,
  },
  ruby: {
    stripLeadingColonNodeType: "simple_symbol",
    multiArgCallType: "call",
    bodyNodeTypes: { body_statement: true },
    headerBeforeBodyToken: { body_statement: true },
    commentNodeType: "comment",
  },
  rust: {
    decoratorSiblingTypes: {
      attribute_item: true,
      outer_attribute_item: true,
    },
    bodyNodeTypes: {
      field_declaration_list: true,
      declaration_list: true,
      enum_variant_list: true,
      block: true,
    },
  },
  scss: CSS_SCSS_GRAMMAR_CONFIG,
  sql: {
    outerWrappers: {
      statement: true,
    },
    transparentModuleWrappers: {
      statement: true,
    },
    bodyNodeTypes: { column_definitions: true },
  },
  swift: {
    decoratorSiblingTypes: { attribute: true },
    bodyNodeTypes: {
      class_body: true,
      protocol_body: true,
      enum_class_body: true,
      function_body: true,
    },
  },
  toml: {
    quoteStyle: "toml",
  },
  tsx: JS_TS_GRAMMAR_CONFIG,
  typescript: JS_TS_GRAMMAR_CONFIG,
  xml: {
    headerChildTypes: {
      STag: true,
      EmptyElemTag: true,
    },
  },
  yaml: {
    quoteStyle: "yaml",
    transparentModuleWrappers: {
      document: true,
      block_node: true,
      block_mapping: true,
    },
  },
};

export const outlineConfigForGrammar = (id?: string): OutlineGrammarConfig | null =>
  id !== undefined && Object.hasOwn(OUTLINE_GRAMMAR_CONFIGS, id)
    ? (OUTLINE_GRAMMAR_CONFIGS[id] ?? null)
    : null;
