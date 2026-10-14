// Vitest's jsdom environment for the VM pools, made to work under Bun.
//
// The stock environment needs two repairs under JavaScriptCore:
//
//  1. jsdom's window inherits from a `WindowProperties` object that is a Proxy
//     (named-property access: `window.someId`), and JavaScriptCore refuses a
//     Proxy in a VM context's global prototype chain ("Proxy is not allowed in
//     the global prototype chain"), so not one file could start. The window's
//     prototype is re-pointed at `EventTarget.prototype`, skipping the Proxy;
//     only `window.<element id>` lookups are lost, which no test uses.
//  2. jsdom 30 builds its window with `vm.createContext(DONT_CONTEXTIFY)`, a
//     context whose own global JavaScriptCore will not let a script replace
//     the built-ins on (`Date = ...` is silently ignored, so fake timers could
//     not fake the clock). An ordinary sandbox object does allow it, so jsdom
//     is handed one for the duration of its window setup.

import vm from "node:vm";
import { builtinEnvironments } from "vitest/runtime";
import type { Environment } from "vitest/runtime";

const stock = builtinEnvironments.jsdom;

function skipWindowProperties(global: object): void {
  const windowProto = Object.getPrototypeOf(global);
  const proxied = Object.getPrototypeOf(windowProto);
  if (proxied === null || proxied === undefined) return;
  Object.setPrototypeOf(windowProto, Object.getPrototypeOf(proxied));
}

const environment: Environment = {
  ...stock,
  async setupVM(options) {
    // Repair 2: jsdom is handed an ordinary sandbox while it builds the window.
    const createContext = vm.createContext;
    vm.createContext = (target, ...rest) =>
      createContext(target === vm.constants.DONT_CONTEXTIFY ? {} : target, ...rest);
    let env;
    try {
      env = await stock.setupVM!(options);
    } finally {
      vm.createContext = createContext;
    }
    let skipped = false;
    return {
      ...env,
      getVmContext() {
        const context = env.getVmContext();
        if (!skipped) skipWindowProperties(context);
        skipped = true;
        return context;
      },
    };
  },
};

export default environment;
