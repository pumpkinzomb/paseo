import { useFetchQuery } from "@/data/query";
import { shouldShowDesktopUpdateSection } from "@/desktop/updates/desktop-updates";
import { getNewPaseoRelease, PASEO_INTEGRATED_BASELINE } from "./paseo-upstream-release";

const RELEASE_REFRESH_MS = 6 * 60 * 60 * 1000;

export function usePaseoUpstreamRelease() {
  const query = useFetchQuery({
    dataShape: "value",
    queryKey: ["paseo-upstream-release", PASEO_INTEGRATED_BASELINE],
    queryFn: ({ signal }) => getNewPaseoRelease(signal),
    enabled: shouldShowDesktopUpdateSection(),
    staleTimeMs: RELEASE_REFRESH_MS,
    gcTime: RELEASE_REFRESH_MS,
    refetchInterval: RELEASE_REFRESH_MS,
    retry: false,
  });
  return query.data ?? null;
}
