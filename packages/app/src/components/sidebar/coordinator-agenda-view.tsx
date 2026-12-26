import { BriefToggle } from "./brief-toggle";
import { activityGroups, type ActivityRecord } from "./coordinator-activity";
import { ConnectionRow, CalendarSource } from "./coordinator-connection";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useSessionStore } from "@/stores/session-store";
import Circle from "lucide-react-native/icons/circle";
import CircleCheck from "lucide-react-native/icons/circle-check";
import { ProfilePanelCurrent } from "@/avatar/profile-panel-current";
import { withUnistyles } from "react-native-unistyles";
import MailIcon from "lucide-react-native/icons/mail";
import CalendarIcon from "lucide-react-native/icons/calendar";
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
  commitmentState,
  type FinishedCommitment,
  relatedTasks,
  type AgendaPrefs,
  type CalendarOption,
  type Commitment,
} from "./coordinator-agenda";

interface Props {
  serverId: string;
  conversation: AssistantConversation;
  pendingMail?: number;
  section?: "brief" | "preferences" | "activity" | "interests" | "connections";
  needsMail?: boolean;
  connect?: (target: "calendar" | "mail") => void;
  initialCalendar?: boolean;
}

export function CoordinatorAgenda({ serverId, conversation, ...options }: Props) {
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
  if (prefs.data && (options.section === "brief" || options.section === "preferences"))
    return (
      <BriefAgenda
        section={options.section}
        prefs={prefs.data}
        busy={save.isPending}
        failed={!!save.error}
        update={save.mutate}
      />
    );
  return prefs.data ? (
    <AgendaBody
      key={key}
      {...options}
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
function BriefAgenda({
  section,
  prefs,
  busy,
  failed,
  update,
}: Options & { section: "brief" | "preferences"; failed: boolean }) {
  const { t } = useTranslation();
  const { desktop, mac, google } = calendarReaders(prefs);
  const failure = failed && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>;
  const flipReminders = useCallback(
    () => update({ ...prefs, reminders: !prefs.reminders }),
    [prefs, update],
  );
  const flipOverview = useCallback(
    () => update({ ...prefs, overview: !prefs.overview }),
    [prefs, update],
  );
  if (section === "brief")
    return (mac && prefs.calendars.length) || (google && prefs.google.length) ? (
      <Today next mac={mac} google={google} prefs={prefs} tasks={[]} />
    ) : null;

  return desktop ? (
    <>
      {failure}
      <BriefToggle
        testID="brief-reminders"
        label={t("defaultAssistant.rail.notifications")}
        hint={t(
          hasSources(prefs)
            ? "defaultAssistant.briefing.reminders"
            : "defaultAssistant.reminderSetup",
        )}
        value={prefs.reminders}
        disabled={busy}
        onChange={flipReminders}
      />
      <BriefToggle
        testID="brief-overview"
        label={t("defaultAssistant.briefing.overview")}
        value={!!prefs.overview && prefs.reminders}
        disabled={busy || !prefs.reminders}
        onChange={flipOverview}
      />
    </>
  ) : null;
}
function supportsNews() {
  return !!getDesktopHost()?.briefNews;
}
function AgendaBody({
  initialCalendar,
  section,
  pendingMail,
  needsMail,
  connect,
  conversation,
  serverId,
  prefs,
  busy,
  update,
  failed,
}: Props & Options & { failed: boolean }) {
  const { t } = useTranslation();
  const { desktop, mac, google, needsCalendar } = calendarReaders(prefs);
  const history = useAgendaHistory({ serverId, conversation, section }, prefs);
  const { pending: tasks, completed } = commitmentState(
    prefs.history && !history.error ? (history.data?.messages ?? []) : [],
    prefs.done,
    Date.now(),
    prefs.reopened,
  );
  const toggle = useCallback(() => update({ ...prefs, history: !prefs.history }), [update, prefs]);
  const news = supportsNews() && (
    <News
      preview={section === "activity"}
      room={agendaKey(serverId, conversation.logicalId)}
      serverId={serverId}
      prefs={prefs}
      busy={busy}
      update={update}
    />
  );
  const calendars = (mac || google) && (
    <Calendars prefs={prefs} busy={busy} update={update} mac={mac} google={google} tasks={tasks} />
  );
  const failure = failed && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>;

  if (section === "interests")
    return (
      <View style={styles.flat}>
        {failure}
        {news || <Text style={styles.detail}>{t("defaultAssistant.newsFailure")}</Text>}
      </View>
    );
  if (section === "activity")
    return (
      <Activity
        completed={completed}
        prefs={prefs}
        update={update}
        busy={busy}
        history={history}
        tasks={tasks}
        needsMail={needsMail}
        needsCalendar={needsCalendar}
        connect={connect}
        toggle={toggle}
        failed={failed}
      >
        <ActivitySummary pendingMail={pendingMail} prefs={prefs} tasks={tasks} />
        {news}
      </Activity>
    );
  const count = prefs.calendars.length + prefs.google.length;

  const sources = calendars && (
    <CalendarConnection count={count} initialCalendar={initialCalendar}>
      {calendars}
    </CalendarConnection>
  );
  const reminders = !!desktop && (
    <ReminderSettings
      room={agendaKey(serverId, conversation.logicalId)}
      prefs={prefs}
      busy={busy}
      update={update}
    />
  );
  const promises = (
    <>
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
    </>
  );
  if (section === "connections")
    return (
      <View style={styles.flat}>
        {failure}
        {sources}
        <Text style={styles.section}>{t("defaultAssistant.rail.preferences")}</Text>
        {reminders && (
          <ConnectionRow kind="reminders" title={t("defaultAssistant.rail.notifications")}>
            {reminders}
          </ConnectionRow>
        )}
        <ConnectionRow kind="promises" title={t("defaultAssistant.promises")}>
          {promises}
        </ConnectionRow>
      </View>
    );
  return (
    <View style={styles.card}>
      <Text style={styles.title}>{t("defaultAssistant.agenda")}</Text>
      {sources}
      {reminders}
      {news}
      {failure}
      <Text style={styles.title}>{t("defaultAssistant.promises")}</Text>
      {promises}
    </View>
  );
}
function CalendarConnection({
  count,
  initialCalendar,
  children: calendars,
}: {
  count: number;
  initialCalendar?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <ConnectionRow
      kind="calendar"
      title={t(count ? "defaultAssistant.rail.manageCalendar" : "defaultAssistant.rail.calendar")}
      initial={initialCalendar}
      detail={count ? t("defaultAssistant.rail.selected", { count }) : undefined}
    >
      {calendars}
    </ConnectionRow>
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
  showEmpty = true,
}: Options & {
  tasks: Commitment[];
  failed: boolean;
  loading: boolean;
  showEmpty?: boolean;
  partial: boolean;
}) {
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
      {showEmpty && !tasks.length && (
        <Text style={styles.detail}>{t("defaultAssistant.clearBrief")}</Text>
      )}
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
function Task({
  task,
  prefs,
  update,
  busy,
  complete = false,
}: Options & { task: FinishedCommitment; complete?: boolean }) {
  const { t } = useTranslation();
  const toggle = useCallback(() => {
    if (!complete) {
      update({ ...prefs, done: [...prefs.done, task.id].slice(-500) });
      return;
    }
    update({
      ...prefs,
      done: prefs.done.filter((id) => id !== task.id),
      reopened: task.closedBy
        ? [...(prefs.reopened ?? []), task.closedBy].slice(-500)
        : prefs.reopened,
    });
  }, [task, prefs, update, complete]);
  const checkState = useMemo(() => ({ checked: complete, disabled: busy }), [complete, busy]);
  const Icon = complete ? CircleCheck : Circle;
  return (
    <PressHighlight
      accessibilityRole="checkbox"
      accessibilityState={checkState}
      aria-checked={complete}
      accessibilityLabel={
        (complete ? t("defaultAssistant.rail.reopen") : t("defaultAssistant.doneTask")) +
        " · " +
        task.text
      }
      disabled={busy}
      onPress={toggle}
      style={styles.taskRow}
      highlightStyle={styles.hover}
    >
      <Icon size={16} color={complete ? "#509F80" : "#91999A"} />
      <View style={styles.taskText}>
        <Text style={complete ? styles.detail : styles.body}>{task.text}</Text>
        <Text style={styles.detail}>
          {task.due} ·{" "}
          {t(
            task.assistant ? "defaultAssistant.promiseAssistant" : "defaultAssistant.promiseOwner",
          )}
        </Text>
      </View>
    </PressHighlight>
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
function ActivitySummary({
  pendingMail,
  prefs,
  tasks,
}: Pick<Props, "pendingMail"> & Pick<Options, "prefs"> & { tasks: Commitment[] }) {
  const { t } = useTranslation();
  const { mac, google } = calendarReaders(prefs);
  return (
    <>
      {" "}
      {pendingMail !== undefined && (
        <Text style={styles.body}>
          Gmail · {t("defaultAssistant.mailPending", { count: pendingMail })}
        </Text>
      )}
      {!!((mac && prefs.calendars.length) || (google && prefs.google.length)) && (
        <Today mac={mac} google={google} prefs={prefs} tasks={tasks} />
      )}
    </>
  );
}
function Today({
  next,
  mac,
  google,
  prefs,
  tasks,
}: Pick<Options, "prefs"> & {
  next?: boolean;
  mac: ReadCalendar | undefined;
  google: GoogleRead | undefined;
  tasks: Commitment[];
}) {
  const { t } = useTranslation();
  const local = useEvents("mac", mac, prefs.calendars);
  const cloud = useEvents("google", google, prefs.google);
  const data = [cloud, local].flatMap((q) => (q.data && !q.error ? [q.data] : []));
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setHours(24, 0, 0, 0);
  const rows = organizeEvents(
    data.flatMap((d) => d.events),
    [...prefs.google, ...prefs.calendars],
    now.getTime(),
  ).filter((row) => next || row.start < tomorrow.getTime());
  if (
    next &&
    data.length &&
    !rows.length &&
    !local.error &&
    !cloud.error &&
    !data.some((d) => d.partial)
  )
    return null;
  return (
    <View style={styles.item}>
      <Text style={styles.section}>
        {t(next ? "defaultAssistant.briefing.next" : "defaultAssistant.todaySchedule")}
      </Text>
      {!data.length ? (
        <Text style={styles.detail}>
          {local.error || cloud.error ? t("defaultAssistant.calendarFailed") : t("common.loading")}
        </Text>
      ) : (
        <Schedule
          googleIds={prefs.google}
          rows={next ? rows.slice(0, 1) : rows}
          tasks={tasks}
          partial={data.some((d) => d.partial) || !!local.error || !!cloud.error}
          preview
        />
      )}
    </View>
  );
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
      <Text style={styles.detail}>{t("defaultAssistant.rail.source")}</Text>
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

          <CalendarSource
            mac
            title={t("defaultAssistant.rail.macCalendar")}
            count={prefs.calendars.length}
            open={!!options}
            onPress={options ? close : choose}
            disabled={busy || picker.isPending}
          />
          {options && <Text style={styles.detail}>{t("defaultAssistant.calendarScope")}</Text>}
          {options && <Picker options={options} busy={busy} prefs={prefs} update={update} />}
        </>
      )}
      {!!selected.length && <Text style={styles.title}>{t("defaultAssistant.agenda")}</Text>}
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
      <CalendarSource
        title={t("defaultAssistant.rail.googleCalendar")}
        count={prefs.google.length}
        open={open}
        onPress={toggle}
        disabled={disabled}
      />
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
  preview = false,
  googleIds,
  rows,
  tasks,
  partial,
}: {
  googleIds: string[];
  preview?: boolean;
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
          {!preview && row.version && (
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
  hover: { backgroundColor: theme.colors.surfaceHover },
  taskRow: {
    flexDirection: "row",
    gap: 9,
    paddingVertical: 6,
    alignItems: "flex-start",
    borderRadius: 10,
  },
  workGroup: { gap: 5 },
  workIcon: { paddingTop: 2 },
  workTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.sm, fontWeight: "600" },
  taskText: { flex: 1, gap: 4 },
  link: {
    borderRadius: 14,
    overflow: "hidden",
    flexGrow: 1,
    flexBasis: 115,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    minHeight: 68,
    backgroundColor: theme.colors.surface2,
    padding: 8,
  },
  linkRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  flat: { gap: 10 },
  section: {
    marginTop: 9,
    color: theme.colors.foregroundMuted,
    fontWeight: "600",
    fontSize: theme.fontSize.sm,
  },
  card: { backgroundColor: theme.colors.surface2, padding: 14, borderRadius: 12, gap: 10 },
  item: { gap: 5, paddingVertical: 4 },
  title: { fontSize: theme.fontSize.base, color: theme.colors.foreground, fontWeight: "600" },
  body: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  detail: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
}));

function calendarReaders(prefs: AgendaPrefs) {
  const desktop = getDesktopHost();
  const mac = desktop?.platform === "darwin" ? desktop.calendarBrief : undefined;
  const google =
    desktop?.platform === "darwin" || desktop?.platform === "win32"
      ? desktop.googleCalendar
      : undefined;
  const needsCalendar = !!(mac || google) && !prefs.google.length && !prefs.calendars.length;
  return { desktop, mac, google, needsCalendar };
}
function useAgendaHistory({ serverId, conversation, section }: Props, prefs: AgendaPrefs) {
  const client = useHostRuntimeClient(serverId);
  const changed = useDebouncedValue(
    useSessionStore((state) =>
      section === "activity" && prefs.history
        ? state.agentLastActivity?.get(conversation.activeAgentId)?.getTime()
        : undefined,
    ),
    1200,
  );
  return useFetchQuery({
    queryKey: [
      "brief-promises",
      serverId,
      conversation.logicalId,
      conversation.activeAgentId,
      changed,
    ],
    refetchInterval: section === "activity" ? 300000 : false,
    enabled: prefs.history && !!client && section !== "interests" && section !== "preferences",
    staleTimeMs: section && section !== "activity" ? 60000 : 0,
    gcTime: section ? 60000 : 0,
    retry: false,
    dataShape: "value",
    queryFn: async () => {
      if (!client) throw Error("Offline");
      return readCommitments(client, conversation);
    },
  });
}
interface HistoryProps {
  completed: FinishedCommitment[];
  prefs: AgendaPrefs;
  history: ReturnType<typeof useAgendaHistory>;
  tasks: Commitment[];
}
function Activity({
  completed,
  prefs,
  update,
  busy,
  history,
  tasks,
  needsMail,
  needsCalendar,
  connect,
  toggle,
  children,
  failed,
}: Options &
  HistoryProps &
  Pick<Props, "connect" | "needsMail"> & {
    needsCalendar: boolean;
    toggle: () => void;
    children: React.ReactNode;
    failed: boolean;
  }) {
  const { t } = useTranslation();
  return (
    <View style={styles.flat}>
      {failed && <Text style={styles.detail}>{t("common.errors.unableToSave")}</Text>}
      <Connections needsMail={needsMail} needsCalendar={needsCalendar} connect={connect} />
      {children}
      {(!prefs.history || !!tasks.length) && (
        <Text style={styles.section}>{t("defaultAssistant.rail.pending")}</Text>
      )}
      {prefs.history ? (
        <TaskList
          showEmpty={!history.data?.work.length && !completed.length}
          tasks={tasks}
          busy={busy}
          prefs={prefs}
          update={update}
          failed={!!history.error}
          loading={history.isLoading}
          partial={!!history.data?.partial}
        />
      ) : (
        <Button variant="outline" disabled={busy} onPress={toggle}>
          {t("defaultAssistant.promisesOn")}
        </Button>
      )}
      <Recent
        prefs={prefs}
        history={history}
        tasks={tasks}
        completed={completed}
        update={update}
        busy={busy}
      />
    </View>
  );
}
function Recent({ prefs, history, tasks, completed, update, busy }: HistoryProps & Options) {
  const { t } = useTranslation();
  const groups = useMemo(
    () =>
      activityGroups(
        prefs.history && !history.error ? (history.data?.work ?? []) : [],
        [...tasks, ...completed].map((task) => task.text),
      ),
    [prefs.history, history.data, history.error, tasks, completed],
  );
  return (
    <>
      {(["ongoing", "recent", "finished"] as const).map((state) => {
        const items = groups[state];
        if (!items.length && !(state === "finished" && completed.length)) return null;
        return (
          <View style={styles.workGroup} key={state}>
            <Text style={styles.section}>{t(`defaultAssistant.rail.${state}` as const)}</Text>
            {items.map((item) => (
              <WorkRow key={item.title} item={item} />
            ))}
            {state === "finished" &&
              completed.map((task) => (
                <Task
                  key={task.id}
                  task={task}
                  prefs={prefs}
                  update={update}
                  busy={busy}
                  complete
                />
              ))}
          </View>
        );
      })}
    </>
  );
}

function WorkRow({ item }: { item: ActivityRecord }) {
  const { i18n } = useTranslation();
  const Icon = item.state === "finished" ? CircleCheck : Circle;
  const date = new Date(item.at).toLocaleString(i18n?.language, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <View style={styles.taskRow}>
      <View style={styles.workIcon}>
        <Icon size={14} color={item.state === "ongoing" ? "#509F80" : "#91999A"} />
      </View>
      <View style={styles.taskText}>
        <Text numberOfLines={2} style={styles.workTitle}>
          {item.title}
        </Text>
        <Text numberOfLines={2} style={styles.detail}>
          {date}
          {item.detail ? " · " + item.detail : ""}
        </Text>
      </View>
    </View>
  );
}

const MailSymbol = withUnistyles(MailIcon, (theme) => ({ color: theme.colors.foreground }));
const CalendarSymbol = withUnistyles(CalendarIcon, (theme) => ({ color: theme.colors.foreground }));
function Connections({
  needsMail,
  needsCalendar,
  connect,
}: Pick<Props, "needsMail" | "connect"> & { needsCalendar: boolean }) {
  const { t } = useTranslation();
  const mail = useCallback(() => connect?.("mail"), [connect]);
  const calendar = useCallback(() => connect?.("calendar"), [connect]);
  if (!needsMail && !needsCalendar) return null;
  return (
    <View style={styles.linkRow}>
      {needsMail && (
        <PressHighlight
          accessibilityRole="button"
          onPress={mail}
          style={styles.link}
          highlightStyle={styles.hover}
        >
          <ProfilePanelCurrent top={0} tone="identity" />
          <MailSymbol size={19} />
          <Text style={styles.body}>{t("defaultAssistant.connectMail")}</Text>
        </PressHighlight>
      )}
      {needsCalendar && (
        <PressHighlight
          accessibilityRole="button"
          onPress={calendar}
          style={styles.link}
          highlightStyle={styles.hover}
        >
          <ProfilePanelCurrent top={0} tone="memory" />
          <CalendarSymbol size={19} />
          <Text style={styles.body}>{t("defaultAssistant.rail.calendar")}</Text>
        </PressHighlight>
      )}
    </View>
  );
}
