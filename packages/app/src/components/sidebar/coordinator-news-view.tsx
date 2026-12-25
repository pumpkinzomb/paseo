import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { getDesktopHost } from "@/desktop/host";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { readStatus, statusKey } from "./coordinator-reminders";
import type { Discovery } from "./coordinator-discovery";
import { readNews, type Headline } from "./coordinator-news";
import type { AgendaPrefs } from "./coordinator-agenda";
interface NewsProps {
  preview?: boolean;
  room: string;
  serverId: string;
  prefs: AgendaPrefs;
  busy: boolean;
  update: (prefs: AgendaPrefs) => void;
}
export function News(props: NewsProps) {
  if (!props.preview) return <Interests {...props} />;
  return props.prefs.news && props.prefs.reminders ? <Preview {...props} /> : null;
}
function Interests({ room, serverId, prefs, busy, update }: NewsProps) {
  const restore = useCallback(() => update({ ...prefs, mutedTopics: [] }), [prefs, update]);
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
    queryKey: ["coordinator-news", room, prefs.interests, prefs.mutedTopics],
    queryFn: () =>
      readNews(client!, prefs.interests ?? "", {
        muted: prefs.mutedTopics,
      }),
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
          {!!prefs.mutedTopics?.length && (
            <Button variant="outline" disabled={busy} onPress={restore}>
              {t("defaultAssistant.restoreTopics")}
            </Button>
          )}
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
    <View style={styles.box}>
      <Text style={styles.info}>{new URL(item.url).hostname}</Text>
      <Button variant="outline" onPress={open}>
        {item.title}
      </Button>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  box: { gap: 8 },
  info: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));

const reasons = {
  recent: "defaultAssistant.pickRecent",
  project: "defaultAssistant.pickProject",
  interest: "defaultAssistant.pickInterest",
  memory: "defaultAssistant.pickMemory",
} as const;
function Preview({
  room,
  prefs,
  busy,
  update,
}: {
  room: string;
  prefs: AgendaPrefs;
  busy: boolean;
  update: (prefs: AgendaPrefs) => void;
}) {
  const { t } = useTranslation();
  const { data } = useFetchQuery({
    dataShape: "value",
    queryKey: [statusKey(room)],
    queryFn: () => readStatus(room),
    staleTimeMs: 0,
    refetchInterval: 60000,
    retry: false,
  });
  const pick = data?.discoveries?.[0];
  const like = useCallback(() => {
    if (pick) update(feedback(prefs, pick, false));
  }, [pick, prefs, update]);
  const mute = useCallback(() => {
    if (pick) update(feedback(prefs, pick, true));
  }, [pick, prefs, update]);
  if (!pick || prefs.mutedTopics?.includes(pick.topic)) return null;
  if (
    (pick.reason === "recent" && !prefs.history) ||
    (pick.reason === "project" && !prefs.overview)
  )
    return null;
  const liked = prefs.likedTopics?.includes(pick.topic);
  return (
    <View style={styles.box}>
      <Text style={styles.info}>{t(reasons[pick.reason], { topic: pick.topic })}</Text>
      <Article item={pick.item} />
      <View style={styles.row}>
        <Button variant="outline" disabled={busy} onPress={like}>
          {t(liked ? "defaultAssistant.pickUndo" : "defaultAssistant.pickLike")}
        </Button>
        <Button variant="outline" disabled={busy} onPress={mute}>
          {t("defaultAssistant.pickMute")}
        </Button>
      </View>
    </View>
  );
}
function feedback(prefs: AgendaPrefs, { topic }: Discovery, mute: boolean) {
  const likedTopics = prefs.likedTopics?.filter((t) => t !== topic) ?? [];
  if (!mute && !prefs.likedTopics?.includes(topic)) likedTopics.unshift(topic);
  return {
    ...prefs,
    likedTopics: likedTopics.slice(0, 40),
    mutedTopics: mute ? [topic, ...(prefs.mutedTopics ?? [])].slice(0, 40) : prefs.mutedTopics,
  };
}
