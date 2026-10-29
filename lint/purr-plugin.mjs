const MESSAGE =
  "Long-lived maps of derived data go through createCache (src/cache.ts); see docs/superpowers/specs/2026-10-20-cache-discipline-design.md §4.3. If this is not a cache, disable inline with a category: constant:, registry:, controller: or index:.";

const QUERY_DEFS_MESSAGE = "define queries with defineQuery() in web/src/queries";

const QUERY_CLIENT_METHODS = new Set([
  "invalidateQueries",
  "refetchQueries",
  "removeQueries",
  "resetQueries",
  "cancelQueries",
  "fetchQuery",
  "prefetchQuery",
  "ensureQueryData",
  "find",
  "findAll",
  "getQueriesData",
]);

const RESTRICTED_QUERY_KEYS = new Set([
  "queryKey",
  "queryFn",
  "staleTime",
  "gcTime",
  "retry",
  "retryOnMount",
]);

function isRestrictedQueryProperty(name) {
  if (!name || typeof name !== "string") return false;
  if (RESTRICTED_QUERY_KEYS.has(name)) return true;
  if (name.startsWith("refetch")) return true;
  return false;
}

function getObjectPropertyName(prop) {
  if (prop.type !== "Property") return null;
  if (!prop.computed && prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") return prop.key.value;
  return null;
}

function unwrap(node) {
  let curr = node;
  while (curr) {
    if (
      curr.type === "TSAsExpression" ||
      curr.type === "TSSatisfiesExpression" ||
      curr.type === "TSNonNullExpression" ||
      curr.type === "TSTypeAssertion" ||
      curr.type === "ParenthesizedExpression"
    ) {
      curr = curr.expression;
    } else {
      break;
    }
  }
  return curr;
}

function isMapOrSetOrWeakMap(node) {
  const unwrapped = unwrap(node);
  if (!unwrapped || unwrapped.type !== "NewExpression") return false;
  const callee = unwrapped.callee;
  if (!callee || callee.type !== "Identifier") return false;
  return callee.name === "Map" || callee.name === "Set" || callee.name === "WeakMap";
}

function getConsumer(node) {
  let curr = node;
  while (curr.parent) {
    const p = curr.parent;
    if (
      p.type === "TSAsExpression" ||
      p.type === "TSSatisfiesExpression" ||
      p.type === "TSNonNullExpression" ||
      p.type === "TSTypeAssertion" ||
      p.type === "ParenthesizedExpression"
    ) {
      curr = p;
    } else {
      return { consumer: p, expr: curr };
    }
  }
  return { consumer: null, expr: curr };
}

function getFunctionName(fn) {
  if (fn.id?.name) return fn.id.name;
  const p = fn.parent;
  if (!p) return null;
  if (p.type === "VariableDeclarator" && p.id?.type === "Identifier") return p.id.name;
  if (p.type === "MethodDefinition") {
    if (p.key?.type === "Identifier") return p.key.name;
    if (p.key?.type === "Literal" && typeof p.key.value === "string") return p.key.value;
  }
  if (p.type === "Property") {
    if (p.key?.type === "Identifier") return p.key.name;
    if (p.key?.type === "Literal" && typeof p.key.value === "string") return p.key.value;
  }
  if (p.type === "PropertyDefinition") {
    if (p.key?.type === "Identifier") return p.key.name;
    if (p.key?.type === "Literal" && typeof p.key.value === "string") return p.key.value;
  }
  return null;
}

export default {
  meta: { name: "purr" },
  rules: {
    "no-adhoc-state": {
      create(context) {
        return {
          NewExpression(node) {
            if (!isMapOrSetOrWeakMap(node)) return;

            const { consumer, expr } = getConsumer(node);
            if (!consumer) return;

            // 1. Module-scope const/let
            // 4. Variable declared directly in body of function/method named create* / make*
            if (consumer.type === "VariableDeclarator" && consumer.init === expr) {
              const varDecl = consumer.parent;
              if (varDecl && varDecl.type === "VariableDeclaration") {
                const parent = varDecl.parent;
                // Module-level: const/let only (not var, not export default)
                if (
                  (varDecl.kind === "const" || varDecl.kind === "let") &&
                  (parent?.type === "Program" ||
                    (parent?.type === "ExportNamedDeclaration" &&
                      parent.parent?.type === "Program"))
                ) {
                  context.report({ node, message: MESSAGE });
                  return;
                }

                // Directly in body of function / arrow / method named create* / make*
                if (parent?.type === "BlockStatement") {
                  const fn = parent.parent;
                  if (
                    fn &&
                    (fn.type === "FunctionDeclaration" ||
                      fn.type === "FunctionExpression" ||
                      fn.type === "ArrowFunctionExpression")
                  ) {
                    const name = getFunctionName(fn);
                    if (name && /^(?:create|make)/.test(name)) {
                      context.report({ node, message: MESSAGE });
                      return;
                    }
                  }
                }
              }
            }

            // 2. Class field
            if (consumer.type === "PropertyDefinition" && consumer.value === expr) {
              context.report({ node, message: MESSAGE });
              return;
            }

            // 3. Constructor this.* assignment
            if (consumer.type === "AssignmentExpression" && consumer.right === expr) {
              if (
                consumer.left.type === "MemberExpression" &&
                consumer.left.object?.type === "ThisExpression"
              ) {
                let curr = consumer.parent;
                while (curr) {
                  if (curr.type === "MethodDefinition" && curr.kind === "constructor") {
                    context.report({ node, message: MESSAGE });
                    return;
                  }
                  if (
                    curr.type === "ClassBody" ||
                    curr.type === "FunctionDeclaration" ||
                    curr.type === "ArrowFunctionExpression" ||
                    (curr.type === "FunctionExpression" && curr.parent?.type !== "MethodDefinition")
                  ) {
                    break;
                  }
                  curr = curr.parent;
                }
              }
            }
          },
        };
      },
    },
    "query-definitions": {
      create(context) {
        return {
          ObjectExpression(node) {
            // QueryClient methods accept standard filters and option overrides.
            // Their arguments are not independent query definitions.
            const call = node.parent;
            if (
              call?.type === "CallExpression" &&
              call.callee?.type === "MemberExpression" &&
              call.callee.property?.type === "Identifier" &&
              QUERY_CLIENT_METHODS.has(call.callee.property.name)
            )
              return;
            const names = node.properties.map(getObjectPropertyName);
            for (const name of names) {
              // A result or diagnostic may carry a key without defining a query.
              if (
                name === "queryKey" &&
                !names.some((other) => other !== "queryKey" && isRestrictedQueryProperty(other))
              )
                continue;
              if (isRestrictedQueryProperty(name)) {
                context.report({
                  node,
                  message: QUERY_DEFS_MESSAGE,
                });
                return;
              }
            }
          },
        };
      },
    },
  },
};
