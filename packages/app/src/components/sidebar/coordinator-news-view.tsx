import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { getDesktopHost } from "@/desktop/host";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { readNews, type Headline } from "./coordinator-news";
import type { AgendaPrefs } from "./coordinator-agenda";
export function News({
  room,
  serverId,
  prefs,
  busy,
  update,
}: {
  room: string;
  serverId: string;
  prefs: AgendaPrefs;
  busy: boolean;
  update: (prefs: AgendaPrefs) => void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const [terms, setTerms] = useState(prefs.interests ?? "");
  const toggle = useCallback(() => update({ ...prefs, news: !prefs.news }), [prefs, update]);
  const save = useCallback(
    () => update({ ...prefs, interests: terms.trim() }),
    [prefs, update, terms],
  );
  const { data, error, isLoading } = useFetchQuery({
    dataShape: "value",
    queryKey: ["coordinator-news", room, prefs.interests],
    queryFn: () => readNews(client!, prefs.interests ?? ""),
    enabled: !!client && !!prefs.news,
    retry: false,
    gcTime: 0,
    staleTimeMs: 3600000,
    refetchInterval: 3600000,
  });
  return (
    <View style={styles.box}>
      <Text style={styles.info}>{t("defaultAssistant.newsScope")}</Text>
      <Button variant="outline" disabled={busy} onPress={toggle}>
        {t(prefs.news ? "defaultAssistant.newsOff" : "defaultAssistant.newsOn")}
      </Button>
      {prefs.news && (
        <>
          <Field label={t("defaultAssistant.interests")}>
            <FormTextInput initialValue={terms} onChangeText={setTerms} maxLength={240} />
          </Field>
          <Button disabled={busy || terms.trim() === (prefs.interests ?? "")} onPress={save}>
            {t("defaultAssistant.saveInterests")}
          </Button>
          {isLoading && <Text style={styles.info}>{t("common.loading")}</Text>}
          {(error || data?.partial) && (
            <Text style={styles.info}>{t("defaultAssistant.newsFailure")}</Text>
          )}
          {data && !data.items.length && !data.partial && (
            <Text style={styles.info}>
              {t(data.empty ? "defaultAssistant.newsEmpty" : "defaultAssistant.noMatches")}
            </Text>
          )}
          {data?.items.map((item) => (
            <Article key={item.url} item={item} />
          ))}
        </>
      )}
    </View>
  );
}
function Article({ item }: { item: Headline }) {
  const open = useCallback(() => {
    void getDesktopHost()?.opener?.openUrl?.(item.url);
  }, [item]);
  return (
    <Button variant="outline" onPress={open}>
      {item.title}
    </Button>
  );
}
const styles = StyleSheet.create((theme) => ({
  box: { gap: 8 },
  info: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
