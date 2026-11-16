const MESSAGE =
  "Long-lived maps of derived data go through createCache (src/cache.ts); see docs/superpowers/specs/2026-10-20-cache-discipline-design.md §4.3. If this is not a cache, disable inline with a category: constant:, registry:, controller: or index:.";

const QUERY_DEFS_MESSAGE = "define queries with defineQuery() in web/src/queries";

const JUMP_CALL_MESSAGE =
  "Jumps and navigation landings go through jump() in web/src/reviewNavigation.ts so Back/Forward (g/G) records every jump.";

const JUMP_STATE_MESSAGE =
  "Navigation landing/restore state (revealRequest, restoreIntent, restorePin, flashLine) is owned by web/src/reviewNavigation.ts; use jump() so Back/Forward (g/G) records every jump.";

const RESTRICTED_NAV_CALLS = new Set([
  "openBlobPanel",
  "beginNav",
  "openRequest",
  "recordVisit",
  "flashLine",
  "flashCommitFocus",
  "focusAndFlash",
]);

const RESTRICTED_NAV_STATE_KEYS = new Set([
  "revealRequest",
  "restoreIntent",
  "restorePin",
  "flashLine",
]);

const RAW_KEYDOWN_MESSAGE =
  "Do not attach raw document/window keydown listeners; register shortcuts in web/src/lib/shortcuts.ts (useDocumentShortcuts) or Escape handlers via pushDismissible (web/src/lib/dismissStack.ts).";

const HARDCODED_SHORTCUT_HINT_MESSAGE =
  "Do not hardcode keyboard shortcut hints in UI labels or tooltips; derive them from SHORTCUTS via withShortcut() or shortcutText() (web/src/lib/shortcuts.ts) so hints and handlers cannot drift.";

const ADHOC_UNDO_TOAST_MESSAGE =
  'Do not construct ad-hoc { label: "Undo" } toast actions; register undoable actions via offerUndo / offerClientUndoToast (web/src/lib/undoStack.ts) so keyboard Undo (u) and the snackbar always share one universal undo stack.';

const ADHOC_LOCAL_STORAGE_MESSAGE =
  "Do not call localStorage directly for UI/feature state; declare persisted state in GlobalUiState / PrUiState (web/src/lib/uiState.ts) and discovery hints/releases in web/src/lib/discovery.ts.";

const LOCAL_STORAGE_METHODS = new Set(["getItem", "setItem", "removeItem"]);

function isLocalStorageTarget(node) {
  const target = unwrap(node);
  if (!target) return false;
  if (target.type === "Identifier" && target.name === "localStorage") return true;
  if (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.object?.type === "Identifier" &&
    (target.object.name === "window" || target.object.name === "globalThis") &&
    target.property?.type === "Identifier" &&
    target.property.name === "localStorage"
  ) {
    return true;
  }
  return false;
}

function isAllowedLocalStorageCall(filename, method, firstArg) {
  const normalized = filename.replaceAll("\\", "/");
  if (
    normalized.endsWith("web/src/lib/prepaintMirror.ts") ||
    normalized.endsWith("web/src/lib/uiState.ts")
  ) {
    return true;
  }
  const argNode = unwrap(firstArg);
  const key =
    argNode?.type === "Literal" && typeof argNode.value === "string" ? argNode.value : null;
  if (normalized.endsWith("web/src/store.ts") && key === "purr.sidebarOpen") {
    return true;
  }
  if (
    method === "removeItem" &&
    key === "purr.railHeight" &&
    (normalized.endsWith("web/src/App.tsx") ||
      normalized.endsWith("web/src/components/Sidebar.tsx"))
  ) {
    return true;
  }
  return false;
}

const SHORTCUT_HINT_ATTRS = new Set(["content", "title", "label", "resolveTooltip", "shortcut"]);

// Matches hardcoded shortcut suffixes/badges such as:
//   "Re-fetch the PR (R)", "Unified view (v)", "Open a pull request (⌘K)",
//   "Match case (on) — ⌥C", "Open this line in the diff (o) — ..."
// while leaving pointer modifier prose ("ctrl/⌘-click", "⌘-click splits") and
// ordinary English words ("(on)", "(optional)", "(regex)", "comment(s)") alone.
const HARDCODED_SHORTCUT_PATTERN =
  /(?:^|\s)\([A-Za-z?/[\]\\]\)(?:\s|$)|\([⌘⌥⌃⇧]+[^)\s]{1,5}\)|—\s*[⌘⌥⌃⇧][A-Za-z0-9,\\↵↩]+|\((?:Ctrl|Cmd|Alt|Shift)\+[^)\s]{1,12}\)|\((?:F[1-9]|F1[0-2]|Esc|Escape|Enter)\)/;

const GLOBAL_EVENT_TARGETS = new Set(["document", "window", "globalThis"]);

function isGlobalDomTarget(node) {
  const target = unwrap(node);
  if (!target) return false;
  if (target.type === "Identifier" && GLOBAL_EVENT_TARGETS.has(target.name)) return true;
  if (
    target.type === "MemberExpression" &&
    !target.computed &&
    target.object?.type === "Identifier" &&
    target.object.name === "document" &&
    target.property?.type === "Identifier" &&
    (target.property.name === "body" || target.property.name === "documentElement")
  ) {
    return true;
  }
  return false;
}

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
    "jump-discipline": {
      create(context) {
        const isDiffPaneFile = (context.filename ?? "")
          .replaceAll("\\", "/")
          .endsWith("web/src/components/DiffPane.tsx");

        function checkStateObject(objNode) {
          const unwrapped = unwrap(objNode);
          if (!unwrapped || unwrapped.type !== "ObjectExpression") return;
          for (const prop of unwrapped.properties) {
            const name = getObjectPropertyName(prop);
            if (!name || !RESTRICTED_NAV_STATE_KEYS.has(name)) continue;
            if (name === "flashLine") {
              const val = unwrap(prop.value);
              if (val?.type === "Literal" && val.value === null) continue;
            }
            context.report({ node: prop, message: JUMP_STATE_MESSAGE });
            return;
          }
        }

        function checkStatePatchExpr(expr) {
          const node = unwrap(expr);
          if (!node) return;
          if (node.type === "ObjectExpression") {
            checkStateObject(node);
            return;
          }
          if (node.type === "ConditionalExpression") {
            checkStatePatchExpr(node.consequent);
            checkStatePatchExpr(node.alternate);
            return;
          }
          if (node.type === "LogicalExpression") {
            checkStatePatchExpr(node.left);
            checkStatePatchExpr(node.right);
            return;
          }
          if (node.type === "SequenceExpression" && node.expressions.length > 0) {
            checkStatePatchExpr(node.expressions[node.expressions.length - 1]);
          }
        }

        function checkStatementsForReturnPatch(stmts) {
          if (!Array.isArray(stmts)) return;
          for (const stmt of stmts) {
            if (!stmt) continue;
            if (stmt.type === "ReturnStatement" && stmt.argument) {
              checkStatePatchExpr(stmt.argument);
            } else if (stmt.type === "BlockStatement") {
              checkStatementsForReturnPatch(stmt.body);
            } else if (stmt.type === "IfStatement") {
              checkStatementsForReturnPatch([stmt.consequent, stmt.alternate]);
            } else if (stmt.type === "SwitchStatement") {
              for (const c of stmt.cases ?? []) checkStatementsForReturnPatch(c.consequent);
            } else if (stmt.type === "TryStatement") {
              checkStatementsForReturnPatch([stmt.block, stmt.handler?.body, stmt.finalizer]);
            }
          }
        }

        function isRestrictedNavCallName(name) {
          if (!RESTRICTED_NAV_CALLS.has(name)) return false;
          if (name === "flashCommitFocus" && isDiffPaneFile) return false;
          return true;
        }

        return {
          CallExpression(node) {
            const callee = node.callee;
            if (callee?.type === "Identifier" && isRestrictedNavCallName(callee.name)) {
              context.report({ node, message: JUMP_CALL_MESSAGE });
              return;
            }
            if (
              callee?.type === "MemberExpression" &&
              !callee.computed &&
              callee.property?.type === "Identifier" &&
              isRestrictedNavCallName(callee.property.name)
            ) {
              context.report({ node, message: JUMP_CALL_MESSAGE });
              return;
            }
            const isSetState =
              (callee?.type === "Identifier" && callee.name === "setState") ||
              (callee?.type === "MemberExpression" &&
                !callee.computed &&
                callee.property?.type === "Identifier" &&
                callee.property.name === "setState");
            if (isSetState && node.arguments.length > 0) {
              const first = unwrap(node.arguments[0]);
              if (
                first?.type === "ArrowFunctionExpression" ||
                first?.type === "FunctionExpression"
              ) {
                if (first.body?.type === "BlockStatement") {
                  checkStatementsForReturnPatch(first.body.body);
                } else {
                  checkStatePatchExpr(first.body);
                }
              } else {
                checkStatePatchExpr(first);
              }
            }
          },
        };
      },
    },
    "shortcut-discipline": {
      create(context) {
        const isComponentFile = /web\/src\/components\//.test(context.filename ?? "");

        function checkTextForShortcutHint(node, text) {
          if (typeof text !== "string" || !text) return;
          if (HARDCODED_SHORTCUT_PATTERN.test(text)) {
            context.report({
              node,
              message: HARDCODED_SHORTCUT_HINT_MESSAGE,
            });
          }
        }

        function checkExprForShortcutHint(expr) {
          const node = unwrap(expr);
          if (!node) return;
          if (node.type === "Literal" && typeof node.value === "string") {
            checkTextForShortcutHint(node, node.value);
            return;
          }
          if (node.type === "TemplateLiteral") {
            const combined = node.quasis
              .map((q) => q.value.cooked ?? q.value.raw ?? "")
              .join("expr");
            checkTextForShortcutHint(node, combined);
            return;
          }
          if (node.type === "ConditionalExpression") {
            checkExprForShortcutHint(node.consequent);
            checkExprForShortcutHint(node.alternate);
          }
        }

        return {
          CallExpression(node) {
            if (node.callee?.type !== "MemberExpression" || node.callee.computed) return;
            const obj = node.callee.object;
            const prop = node.callee.property;
            if (
              isGlobalDomTarget(obj) &&
              prop?.type === "Identifier" &&
              (prop.name === "addEventListener" || prop.name === "removeEventListener")
            ) {
              const firstArg = node.arguments?.[0];
              if (firstArg?.type === "Literal" && firstArg.value === "keydown") {
                context.report({
                  node,
                  message: RAW_KEYDOWN_MESSAGE,
                });
              }
            }
            if (
              isLocalStorageTarget(obj) &&
              prop?.type === "Identifier" &&
              LOCAL_STORAGE_METHODS.has(prop.name) &&
              !isAllowedLocalStorageCall(context.filename ?? "", prop.name, node.arguments?.[0])
            ) {
              context.report({
                node,
                message: ADHOC_LOCAL_STORAGE_MESSAGE,
              });
            }
          },
          JSXElement(node) {
            const nameNode = node.openingElement?.name;
            if (
              nameNode?.type === "JSXIdentifier" &&
              (nameNode.name === "Kbd" || nameNode.name === "kbd")
            ) {
              for (const child of node.children ?? []) {
                if (child.type === "JSXText" && child.value.trim().length > 0) {
                  context.report({
                    node: child,
                    message: HARDCODED_SHORTCUT_HINT_MESSAGE,
                  });
                }
              }
            }
          },
          Literal(node) {
            if (!isComponentFile || typeof node.value !== "string") return;
            checkTextForShortcutHint(node, node.value);
          },
          TemplateLiteral(node) {
            if (!isComponentFile) return;
            const combined = node.quasis
              .map((q) => q.value.cooked ?? q.value.raw ?? "")
              .join("expr");
            checkTextForShortcutHint(node, combined);
          },
          JSXAttribute(node) {
            if (isComponentFile) return;
            if (node.name?.type !== "JSXIdentifier") return;
            if (!SHORTCUT_HINT_ATTRS.has(node.name.name)) return;
            if (!node.value) return;
            if (node.value.type === "Literal") {
              checkTextForShortcutHint(node.value, node.value.value);
            } else if (node.value.type === "JSXExpressionContainer") {
              checkExprForShortcutHint(node.value.expression);
            }
          },
          Property(node) {
            if (isComponentFile) return;
            const propName = getObjectPropertyName(node);
            if (!propName || !SHORTCUT_HINT_ATTRS.has(propName)) return;
            checkExprForShortcutHint(node.value);
          },
          ObjectExpression(node) {
            let labelProp = null;
            let hasRun = false;
            for (const prop of node.properties ?? []) {
              const name = getObjectPropertyName(prop);
              if (name === "label") labelProp = prop;
              else if (name === "run") hasRun = true;
            }
            if (!labelProp || !hasRun) return;
            const val = unwrap(labelProp.value);
            if (
              val?.type === "Literal" &&
              typeof val.value === "string" &&
              val.value.trim().toLowerCase() === "undo"
            ) {
              context.report({
                node: labelProp,
                message: ADHOC_UNDO_TOAST_MESSAGE,
              });
            }
          },
        };
      },
    },
  },
};
