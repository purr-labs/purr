import { QueryClient } from "@tanstack/react-query";

// Server data is fetched once and updated explicitly by actions (mirroring the
// pre-React app), so queries never go stale or refetch on their own.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  },
});
