import { News } from "./coordinator-news-view";
import { EventEditor } from "./coordinator-event-editor";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AssistantConversation } from "@getpaseo/protocol/messages";
import { hasSources } from "./coordinator-agenda-watch";
import { readStatus, statusKey } from "./coordinator-reminders";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getDesktopHost } from "@/desktop/host";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import {
  agendaKey,
  agendaPrefs,
  readAgendaPrefs,
  agendaChanged,
  googleList,
  calendarList,
  calendarResult,
  organizeEvents,
  readCommitments,
  commitments,
  relatedTasks,
  type AgendaPrefs,
  type CalendarOption,
  type Commitment,
} from "./coordinator-agenda";

interface Props {
  serverId: string;
  conversation: AssistantConversation;
}

export function CoordinatorAgenda({ serverId, conversation }: Props) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const key = agendaKey(serverId, conversation.logicalId);
  const prefs = useFetchQuery({
    queryKey: [key],
    dataShape: "value",
    staleTimeMs: 60_000,
    retry: false,
    queryFn: async () => {
      const stored = await AsyncStorage.getItem(key);
      return readAgendaPrefs(stored);
    },
  });
  const save = useMutation({
    mutationFn: async (value: AgendaPrefs) => {
      const next = agendaPrefs.parse(value);
      await AsyncStorage.setItem(key, JSON.stringify(next));
      cache.setQueryData([key], next);
      if (typeof window !== "undefined") window.dispatchEvent(new Event(agendaChanged));
    },
  });
  if (prefs.error) return <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>;
  return prefs.data ? (
    <AgendaBody
      key={key}
      conversation={conversation}
      serverId={serverId}
      prefs={prefs.data}
      busy={save.isPending}
      failed={!!save.error}
      update={save.mutate}
    />
  ) : null;
}
interface Options {
  prefs: AgendaPrefs;
  busy: boolean;
  update: (value: AgendaPrefs) => void;
}
function supportsNews() {
  return !!getDesktopHost()?.briefNews;
}
function AgendaBody({
  conversation,
  serverId,
  prefs,
  busy,
  update,
  failed,
}: Props & Options & { failed: boolean }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const desktop = getDesktopHost();
  const mac = desktop?.platform === "darwin" ? desktop.calendarBrief : undefined;
  const google =
    desktop?.platform === "darwin" || desktop?.platform === "win32"
      ? desktop.googleCalendar
      : undefined;
  const history = useFetchQuery({
    queryKey: ["brief-promises", serverId, conversation.logicalId, conversation.activeAgentId],
    enabled: prefs.history && !!client,
    staleTimeMs: 0,
    gcTime: 0,
    retry: false,
    dataShape: "value",
    queryFn: async () => {
      if (!client) throw Error("Offline");
      return readCommitments(client, conversation);
    },
  });
  const tasks =
    prefs.history && !history.error
      ? commitments(history.data?.messages ?? [], prefs.done, Date.now())
      : [];
  const toggle = useCallback(() => update({ ...prefs, history: !prefs.history }), [update, prefs]);
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("defaultAssistant.agenda")}</Text>
      {!!desktop && (
        <ReminderSettings
          room={agendaKey(serverId, conversation.logicalId)}
          prefs={prefs}
          busy={busy}
          update={update}
        />
      )}
      {supportsNews() && (
        <News
          room={agendaKey(serverId, conversation.logicalId)}
          serverId={serverId}
          prefs={prefs}
          busy={busy}
          update={update}
        />
      )}
      {failed && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>}
      {(mac || google) && (
        <Calendars
          prefs={prefs}
          busy={busy}
          update={update}
          mac={mac}
          google={google}
          tasks={tasks}
        />
      )}
      <Text style={styles.title}>{t("defaultAssistant.promises")}</Text>
      <Text style={styles.detail}>{t("defaultAssistant.promiseScope")}</Text>
      {prefs.history && (
        <TaskList
          tasks={tasks}
          busy={busy}
          prefs={prefs}
          update={update}
          failed={!!history.error}
          loading={history.isLoading}
          partial={!!history.data?.partial}
        />
      )}
      <Button variant="outline" disabled={busy} onPress={toggle}>
        {t(prefs.history ? "defaultAssistant.promisesOff" : "defaultAssistant.promisesOn")}
      </Button>
    </View>
  );
}
function ReminderSettings({ room, prefs, busy, update }: Options & { room: string }) {
  const { t } = useTranslation();
  const overview = useCallback(
    () => update({ ...prefs, overview: !prefs.overview }),
    [prefs, update],
  );
  const enabled = prefs.reminders && hasSources(prefs);
  const toggle = useCallback(
    () => update({ ...prefs, reminders: !prefs.reminders }),
    [prefs, update],
  );
  const { data, error } = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 0,
    refetchInterval: 60000,
    queryKey: [statusKey(room)],
    queryFn: () => readStatus(room),
    enabled,
    retry: false,
  });
  const fmt = (ms: number) =>
    new Date(ms).toLocaleString(undefined, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  const stale = !!data && Date.now() > data.next + 120000;
  return (
    <>
      <Text style={styles.detail}>
        {t(hasSources(prefs) ? "defaultAssistant.reminderInfo" : "defaultAssistant.reminderSetup")}
      </Text>
      <Button variant="outline" disabled={busy} onPress={overview}>
        {t(prefs.overview ? "defaultAssistant.overviewOff" : "defaultAssistant.overviewOn")}
      </Button>
      <Button variant="outline" disabled={busy} onPress={toggle}>
        {t(prefs.reminders ? "defaultAssistant.reminderOff" : "defaultAssistant.reminderOn")}
      </Button>
      {enabled && data && (
        <Text style={styles.detail}>
          {t("defaultAssistant.reminderStatus", { last: fmt(data.checked), next: fmt(data.next) })}
        </Text>
      )}
      {enabled && (error || stale || !data) && (
        <Text style={styles.detail}>{t("defaultAssistant.reminderPending")}</Text>
      )}
      {enabled &&
        data?.issues.map((issue) => (
          <Text key={issue} style={styles.detail}>
            {t(`defaultAssistant.reminderIssue.${issue}`)}
          </Text>
        ))}
    </>
  );
}
function TaskList({
  tasks,
  busy,
  prefs,
  update,
  failed,
  loading,
  partial,
}: Options & { tasks: Commitment[]; failed: boolean; loading: boolean; partial: boolean }) {
  const { t } = useTranslation();
  const [more, setMore] = useState(false);
  const expand = useCallback(() => setMore(true), []);
  const undo = useCallback(
    () => update({ ...prefs, done: prefs.done.slice(0, -1) }),
    [prefs, update],
  );
  if (loading) return <Text style={styles.detail}>{t("common.loading")}</Text>;
  if (failed) return <Text style={styles.detail}>{t("defaultAssistant.historyFailed")}</Text>;
  return (
    <>
      {partial && <Text style={styles.detail}>{t("defaultAssistant.historyPartial")}</Text>}
      {!tasks.length && <Text style={styles.detail}>{t("defaultAssistant.clearBrief")}</Text>}
      {tasks.slice(0, more ? undefined : 3).map((task) => (
        <Task key={task.id} task={task} prefs={prefs} busy={busy} update={update} />
      ))}
      {!more && tasks.length > 3 && (
        <Button variant="outline" onPress={expand}>
          {t("defaultAssistant.agendaMore", { count: tasks.length - 3 })}
        </Button>
      )}
      {!!prefs.done.length && (
        <Button variant="outline" onPress={undo} disabled={busy}>
          {t("defaultAssistant.undoTask")}
        </Button>
      )}
    </>
  );
}
function Task({ task, prefs, update, busy }: Options & { task: Commitment }) {
  const { t } = useTranslation();
  const done = useCallback(
    () => update({ ...prefs, done: [...prefs.done, task.id].slice(-500) }),
    [task, prefs, update],
  );
  return (
    <View style={styles.item}>
      <Text style={styles.body}>
        {task.due} · {task.text}
      </Text>
      <Text style={styles.detail}>
        {t(task.assistant ? "defaultAssistant.promiseAssistant" : "defaultAssistant.promiseOwner")}{" "}
        · {new Date(task.at).toLocaleString()}
      </Text>
      <Button variant="outline" disabled={busy} onPress={done}>
        {t("defaultAssistant.doneTask")}
      </Button>
    </View>
  );
}
type ReadCalendar = (arg: "choose" | string[]) => Promise<unknown>;
type GoogleRead = (
  arg: "choose" | "add" | "add-edit" | { remove: string } | string[],
) => Promise<unknown>;
function useEvents(source: string, read: ReadCalendar | undefined, selected: string[]) {
  return useFetchQuery({
    queryKey: ["local-calendar-events", source, selected],
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
    retry: false,
    enabled: !!read && !!selected.length,
    queryFn: async () => calendarResult.parse(await read!(selected)),
  });
}
function Calendars({
  prefs,
  busy,
  update,
  mac,
  google,
  tasks,
}: Options & {
  mac: ReadCalendar | undefined;
  google: GoogleRead | undefined;
  tasks: Commitment[];
}) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<CalendarOption[] | null>(null);
  const picker = useMutation({
    mutationFn: async () => calendarList.parse(await mac!("choose")),
    onSuccess: (result) => setOptions(result.calendars),
  });
  const local = useEvents("mac", mac, prefs.calendars);
  const cloud = useEvents("google", google, prefs.google);
  const { mutate } = picker;
  const choose = useCallback(() => mutate(), [mutate]);
  const close = useCallback(() => setOptions(null), []);
  const clear = useCallback(() => update({ ...prefs, calendars: [], google: [] }), [prefs, update]);
  const { refetch: refreshMac } = local;
  const { refetch: refreshGoogle } = cloud;
  const refresh = useCallback(() => {
    if (mac && prefs.calendars.length) void refreshMac();
    if (google && prefs.google.length) void refreshGoogle();
  }, [mac, google, prefs, refreshMac, refreshGoogle]);
  const selected = [...prefs.google, ...prefs.calendars];
  const data = [cloud, local].flatMap((q) => (q.data && !q.error ? [q.data] : []));
  return (
    <>
      {selected.length > 0 && data.length > 0 && (
        <Schedule
          googleIds={prefs.google}
          rows={organizeEvents(
            data.flatMap((d) => d.events),
            selected,
            Date.now(),
          )}
          tasks={tasks}
          partial={data.some((d) => d.partial) || !!local.error || !!cloud.error}
        />
      )}
      {(local.isLoading || cloud.isLoading) && (
        <Text style={styles.detail}>{t("common.loading")}</Text>
      )}
      {google && (
        <GooglePicker
          read={google}
          prefs={prefs}
          busy={busy}
          update={update}
          error={!!cloud.error}
          refresh={refreshGoogle}
        />
      )}
      {mac && (
        <>
          {(picker.error || local.error) && (
            <Text style={styles.detail}>{t("defaultAssistant.calendarFailed")}</Text>
          )}
          <Text style={styles.detail}>{t("defaultAssistant.calendarScope")}</Text>
          <Button
            variant="outline"
            disabled={busy || picker.isPending}
            onPress={options ? close : choose}
          >
            {options
              ? t("common.actions.close")
              : t("defaultAssistant.pickCalendars", { count: prefs.calendars.length })}
          </Button>
          {options && <Picker options={options} busy={busy} prefs={prefs} update={update} />}
        </>
      )}
      {!!selected.length && (
        <>
          <Button
            variant="outline"
            disabled={local.isFetching || cloud.isFetching}
            onPress={refresh}
          >
            {t("common.actions.reload")}
          </Button>
          <Button variant="outline" disabled={busy} onPress={clear}>
            {t("defaultAssistant.clearCalendars")}
          </Button>
        </>
      )}
    </>
  );
}
function GooglePicker({
  prefs,
  busy,
  update,
  read,
  error,
  refresh,
}: Options & { read: GoogleRead; error: boolean; refresh: () => unknown }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const picker = useMutation({
    mutationFn: async (action: "choose" | "add" | "add-edit" | { remove: string }) =>
      googleList.parse(await read(action)),
    onSuccess: (result, action) => {
      setOpen(true);
      if (typeof action === "object") {
        const keep = new Set(result.calendars.map((c) => c.id));
        update({ ...prefs, google: prefs.google.filter((id) => keep.has(id)) });
      } else if (
        result.addedPrimary &&
        (action === "add" || action === "add-edit") &&
        prefs.google.length < 128 &&
        !prefs.google.includes(result.addedPrimary)
      ) {
        update({ ...prefs, google: [...prefs.google, result.addedPrimary] });
      } else if (prefs.google.length) void refresh();
    },
  });
  const { mutate } = picker;
  const toggle = useCallback(() => {
    if (open) setOpen(false);
    else mutate("choose");
  }, [open, mutate]);
  const add = useCallback(() => mutate("add"), [mutate]);
  const connectEdit = useCallback(() => mutate("add-edit"), [mutate]);
  const select = useCallback(
    (value: AgendaPrefs) => update({ ...prefs, google: value.calendars }),
    [prefs, update],
  );
  const googlePrefs = useMemo(() => ({ ...prefs, calendars: prefs.google }), [prefs]);
  const disabled = busy || picker.isPending;
  return (
    <>
      <Button variant="outline" onPress={toggle} disabled={disabled}>
        {open
          ? t("common.actions.close")
          : t("defaultAssistant.googleCalendars", { count: prefs.google.length })}
      </Button>
      {(error || picker.error) && (
        <Text style={styles.detail}>{t("defaultAssistant.googleCalendarError")}</Text>
      )}
      {picker.isPending && <Text style={styles.detail}>{t("common.loading")}</Text>}
      {open && (
        <>
          <Text style={styles.detail}>{t("defaultAssistant.googleSetup")}</Text>
          <Button variant="outline" onPress={add} disabled={disabled}>
            {t("defaultAssistant.googleAdd")}
          </Button>
          <Button variant="outline" onPress={connectEdit} disabled={disabled}>
            {t("defaultAssistant.googleEdit")}
          </Button>
          {picker.data?.accounts.map((name) => (
            <RemoveAccount
              key={name}
              name={name}
              remove={mutate}
              busy={disabled}
              failed={picker.data.failed.includes(name)}
            />
          ))}
          {picker.data && (
            <Picker
              google
              options={picker.data.calendars}
              busy={disabled}
              prefs={googlePrefs}
              update={select}
            />
          )}
        </>
      )}
    </>
  );
}
function RemoveAccount({
  name,
  remove,
  busy,
  failed,
}: {
  name: string;
  remove: (arg: { remove: string }) => void;
  busy: boolean;
  failed: boolean;
}) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const disconnect = useCallback(() => {
    if (confirm) remove({ remove: name });
    else setConfirm(true);
  }, [name, confirm, remove]);
  return (
    <>
      <Text style={styles.detail}>
        {name}
        {failed ? " · " + t("defaultAssistant.googleCalendarError") : ""}
      </Text>
      <Button variant="outline" disabled={busy} onPress={disconnect}>
        {t(confirm ? "defaultAssistant.googleConfirm" : "defaultAssistant.googleRemove")}
      </Button>
    </>
  );
}
function Picker({
  options,
  prefs,
  busy,
  update,
  google = false,
}: Options & { options: CalendarOption[]; google?: boolean }) {
  const { t } = useTranslation();
  return (
    <View style={styles.item}>
      {!options.length && <Text style={styles.detail}>{t("defaultAssistant.calendarEmpty")}</Text>}
      {options.map((option) => (
        <View key={option.id} style={styles.item}>
          <CalendarRow option={option} busy={busy} prefs={prefs} update={update} />
          {option.writable && prefs.calendars.includes(option.id) && (
            <EventEditor calendar={option.id} google={google} />
          )}
        </View>
      ))}
    </View>
  );
}
function CalendarRow({ option, prefs, busy, update }: Options & { option: CalendarOption }) {
  const selected = prefs.calendars.includes(option.id);
  const change = useCallback(
    () =>
      update({
        ...prefs,
        calendars: selected
          ? prefs.calendars.filter((id) => id !== option.id)
          : [...prefs.calendars, option.id],
      }),
    [selected, prefs, update, option.id],
  );
  return (
    <Button
      variant="outline"
      onPress={change}
      disabled={busy || (!selected && prefs.calendars.length >= 128)}
    >
      {selected ? "✓ " : "○ "}
      {option.account} · {option.name}
    </Button>
  );
}
function Schedule({
  googleIds,
  rows,
  tasks,
  partial,
}: {
  googleIds: string[];
  rows: ReturnType<typeof organizeEvents>;
  tasks: Commitment[];
  partial: boolean;
}) {
  const { t } = useTranslation();
  const [more, setMore] = useState(false);
  const expand = useCallback(() => setMore(true), []);
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  return (
    <>
      {partial && <Text style={styles.detail}>{t("defaultAssistant.calendarPartial")}</Text>}
      {!rows.length && <Text style={styles.detail}>{t("defaultAssistant.clearBrief")}</Text>}
      {rows.slice(0, more ? undefined : 5).map((row) => (
        <View key={row.id} style={styles.item}>
          <Text style={styles.body}>{row.title || t("defaultAssistant.privateEvent")}</Text>
          <Text style={styles.detail}>
            {row.day} ·{" "}
            {row.allDay
              ? t("defaultAssistant.allDay")
              : time.format(row.start) + " – " + time.format(row.end)}
            {row.conflict ? " · " + t("defaultAssistant.calendarConflict") : ""}
          </Text>
          {row.version && (
            <EventEditor
              key={row.version}
              calendar={row.calendar}
              google={googleIds.includes(row.calendar)}
              event={row}
            />
          )}
          {relatedTasks(row.title, row.day, tasks).map((task) => (
            <Text key={task.id} style={styles.body}>
              {t("defaultAssistant.preparation")} · {task.text}
            </Text>
          ))}
        </View>
      ))}
      {!more && rows.length > 5 && (
        <Button variant="outline" onPress={expand}>
          {t("defaultAssistant.agendaMore", { count: rows.length - 5 })}
        </Button>
      )}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  card: { backgroundColor: theme.colors.surface2, padding: 14, borderRadius: 12, gap: 10 },
  item: { gap: 5, paddingVertical: 4 },
  title: { fontSize: theme.fontSize.base, color: theme.colors.foreground, fontWeight: "600" },
  body: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  detail: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));
