import { createContext } from "react";

export type DiffSurface =
  | { readonly kind: "pr" }
  | {
      readonly kind: "commit";
      /** The repo as `owner/name`, used whole. */
      readonly repoPath: string;
      readonly oid: string;
      readonly parent?: string;
      readonly generated?: boolean;
    };

export const DEFAULT_DIFF_SURFACE: DiffSurface = { kind: "pr" };

export const DiffSurfaceContext = createContext<DiffSurface>(DEFAULT_DIFF_SURFACE);
