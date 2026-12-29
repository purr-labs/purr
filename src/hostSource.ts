// What fills a server's slot with its engine: the one place an engine is made. The slots
// (`hostSlots.ts`) and whoever asks a host through them know no engine.

import { hostProfile } from "./account/hostProfile.ts";
import type { Deepener } from "./deepen.ts";
import {
  createEngine,
  engineAccount,
  type Engine,
  type EngineOptions,
  type SharedServices,
} from "./engine.ts";
import { createGitHubContext, type GitHubContext } from "./github.ts";
import type { HostDescriptor } from "./hostSlots.ts";
import { providerCapabilities } from "./providers/capabilities.ts";

/** A server to start purr with: its slot's source, once what every server shares is there. */
export interface HostSource {
  readonly descriptor: HostDescriptor;
  /** The history downloads it was given ready-made: no two servers may share them. */
  readonly deepen?: Deepener | undefined;
  /** As `SlotSource.make`, its engine over `shared`. */
  make(signal: AbortSignal, shared: SharedServices): Promise<Engine>;
}

/** What an engine is made over, and the scope that ends it. */
export type SourceContext = Pick<
  GitHubContext,
  "github" | "connectivity" | "account" | "identities" | "scope"
>;

/**
 * The GitHub server `host`. Its context is made with its engine, anew at each try: until then no
 * keychain, `gh` or GitHub is read for it. A context whose engine can't be made is closed.
 */
export const githubServer = (
  host: string,
  makeContext: (options: { host: string }) => SourceContext = createGitHubContext,
): HostSource => ({
  descriptor: {
    host,
    webOrigin: hostProfile(host).web,
    get capabilities() {
      return providerCapabilities(host);
    },
  },
  make: async (signal, shared) => {
    const { scope, github, connectivity, account, identities } = makeContext({ host });
    try {
      return await createEngine({ github, connectivity, account, identities }, shared, signal);
    } catch (error) {
      scope.dispose();
      throw error;
    }
  },
});

/**
 * The server of a ready-made context. It works once, for the context is one: trying it again is
 * refused. The context goes with the engine made of it, or with purr when that closes first; a
 * start that fails leaves it to whoever made it.
 */
export const slotOf = (options: EngineOptions): HostSource => {
  const { host, web } = engineAccount(options).host();
  const capabilities = options.capabilities ?? providerCapabilities;
  let used = false;
  return {
    descriptor: {
      host,
      webOrigin: web,
      get capabilities() {
        return capabilities(host);
      },
    },
    deepen: options.deepen,
    make: async (signal, shared) => {
      if (used) throw new Error(`${host} can't be tried again: restart purr`);
      used = true;
      try {
        return await createEngine(options, shared, signal);
      } catch (error) {
        if (signal.aborted) options.github.scope?.dispose();
        throw error;
      }
    },
  };
};
