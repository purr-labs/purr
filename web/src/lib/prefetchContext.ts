import { createContext } from "react";
import type { FileView } from "@purr/api-types";

export const PrefetchContext = createContext<(files: readonly FileView[]) => void>(() => {});
