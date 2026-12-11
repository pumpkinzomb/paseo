import { useFetchQuery } from "@/data/query";
import { shouldShowDesktopUpdateSection } from "@/desktop/updates/desktop-updates";
import { resolveAppVersion } from "@/utils/app-version";
import { getNewPaseoRelease } from "./paseo-upstream-release";

const RELEASE_REFRESH_MS = 6 * 60 * 60 * 1000;

export function usePaseoUpstreamRelease() {
  const appVersion = resolveAppVersion();
  const query = useFetchQuery({
    dataShape: "value",
    queryKey: ["paseo-upstream-release", appVersion],
    queryFn: ({ signal }) => getNewPaseoRelease(signal, appVersion),
    enabled: Boolean(appVersion) && shouldShowDesktopUpdateSection(),
    staleTimeMs: RELEASE_REFRESH_MS,
    gcTime: RELEASE_REFRESH_MS,
    refetchInterval: RELEASE_REFRESH_MS,
    retry: false,
  });
  return query.data ?? null;
}
