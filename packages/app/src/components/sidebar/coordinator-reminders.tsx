import { useSessionStore } from "@/stores/session-store";
import { overview } from "./coordinator-overview";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useFetchQuery } from "@/data/query";
import { useQueryClient } from "@tanstack/react-query";
import { getDesktopHost } from "@/desktop/host";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { key, readPin, type Pin } from "@/default-assistant/coordinator-pin";
import { resolveCoordinator } from "./coordinator-inbox";
import type { AgendaPrefs } from "./coordinator-agenda";
import type { TFunction } from "i18next";
import {
  agendaChanged,
  agendaKey,
  readAgendaPrefs,
  appointmentTime,
  commitments,
  readCommitments,
} from "./coordinator-agenda";
import { checkAgenda, hasSources, watchState, type Digest } from "./coordinator-agenda-watch";

export const statusKey = (room: string) => room + ".watch";
export async function readStatus(room: string) {
  const raw = await AsyncStorage.getItem(statusKey(room));
  return raw ? watchState.parse(JSON.parse(raw)) : null;
}
export function CoordinatorReminders() {
  const { data: pin } = useFetchQuery({
    dataShape: "value",
    queryKey: [key],
    queryFn: readPin,
    staleTimeMs: 60000,
  });
  const server = pin?.serverId ?? "";
  const client = useHostRuntimeClient(server);
  const connected = useHostRuntimeIsConnected(server);
  const { data, error } = useFetchQuery({
    dataShape: "value",
    queryKey: ["coordinator-brief", server, pin?.agentId],
    enabled: !!pin && !!client && connected,
    retry: false,
    staleTimeMs: 60000,
    refetchIntervalInBackground: true,
    refetchInterval: (query) => (query.state.error ? 300000 : false),
    queryFn: () => resolveCoordinator(client!, pin!.agentId),
  });
  if (!pin || !client || !connected || !data || error) return null;
  const room = agendaKey(server, data.logicalId);
  return <Monitor key={room} room={room} pin={pin} client={client} />;
}
type Client = NonNullable<ReturnType<typeof useHostRuntimeClient>>;
function Monitor({ room, pin, client }: { room: string; pin: Pin; client: Client }) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const { data: prefs, error } = useFetchQuery({
    dataShape: "value",
    queryKey: [room],
    queryFn: async () => {
      const raw = await AsyncStorage.getItem(room);
      return readAgendaPrefs(raw);
    },
    staleTimeMs: 60000,
  });
  useEffect(() => {
    const host = getDesktopHost();
    if (!host || error || !prefs?.reminders || !hasSources(prefs)) return;
    let stopped = false;
    let running = false;
    let revision = 0;
    let started = 0;
    const current = async () => {
      const active = await readPin();
      const raw = await AsyncStorage.getItem(room);
      return (
        !stopped &&
        revision === started &&
        active?.agentId === pin.agentId &&
        active.serverId === pin.serverId &&
        JSON.stringify(readAgendaPrefs(raw)) === JSON.stringify(prefs)
      );
    };
    // Cache only IDs and deadlines. Invalidate on activity, handoff or after 30 minutes.
    let snapshot:
      | {
          revision: string;
          expires: number;
          deadlines: { id: string; due: string; start: number | undefined }[];
        }
      | undefined;
    const loadDeadlines = async (day: string) => {
      const conversation = await resolveCoordinator(client, pin.agentId);
      if (agendaKey(pin.serverId, conversation.logicalId) !== room)
        throw Error("Coordinator changed");
      const store = useSessionStore.getState();
      const active = conversation.activeAgentId;
      const activity =
        store.agentLastActivity.get(active) ??
        store.sessions[pin.serverId]?.agents.get(active)?.lastActivityAt;
      const activityKey = [active, activity?.getTime(), day].join("/");
      if (
        !snapshot ||
        !activity ||
        snapshot.revision !== activityKey ||
        snapshot.expires <= Date.now()
      ) {
        const history = await readCommitments(client, conversation);
        const deadlines = commitments(history.messages, prefs.done, Date.now()).map(
          ({ id, due, text }) => ({ id, due, start: appointmentTime(text, due) }),
        );
        snapshot = { revision: activityKey, expires: Date.now() + 1800000, deadlines };
      }
      return {
        count: snapshot.deadlines.filter((item) => item.due <= day).length,
        appointments: snapshot.deadlines.flatMap(({ id, start }) =>
          start === undefined ? [] : [{ id: "task/" + id, start }],
        ),
      };
    };
    const notify = async (d: Digest) => {
      const parts = notificationParts(d, prefs, t);
      return (
        (await host.notification?.sendNotification?.({
          title: pin.name,
          body: parts.join(" · "),
        })) ?? false
      );
    };
    const preferences = JSON.stringify([
      prefs.history,
      prefs.overview,
      prefs.news,
      prefs.calendars,
      prefs.google,
      prefs.done.length,
    ]);
    const check = async () => {
      if (!(await current())) return;
      const last = await readStatus(room);
      if (last && (started > 0 || last.preferences !== preferences)) last.next = 0;
      const state = await checkAgenda(prefs, last ?? undefined, {
        mac: host.platform === "darwin" ? host.calendarBrief : undefined,
        google: host.googleCalendar,
        overview:
          prefs.overview || prefs.news ? () => overview(client, pin, room, prefs) : undefined,
        due: loadDeadlines,
        current,
        notify,
        save: async (value) =>
          AsyncStorage.setItem(statusKey(room), JSON.stringify({ ...value, preferences })),
      });
      if (state && !stopped) cache.setQueryData([statusKey(room)], state);
    };
    const run = async () => {
      if (stopped || running) return;
      running = true;
      started = revision;
      try {
        if (navigator.locks) await navigator.locks.request(statusKey(room), check);
        else await check();
      } catch {
        if (!stopped) cache.setQueryData([statusKey(room)], null);
      } finally {
        running = false;
        if (!stopped && started !== revision) void run();
        else {
          started = 0;
          revision = 0;
        }
      }
    };
    void run();
    const refresh = () => {
      revision++;
      void run();
    };
    window.addEventListener(agendaChanged, refresh);
    const timer = setInterval(run, 60000);
    window.addEventListener("focus", run);
    window.addEventListener("online", run);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener(agendaChanged, refresh);
      window.removeEventListener("focus", run);
      window.removeEventListener("online", run);
    };
  }, [cache, room, client, prefs, error, pin, t]);
  return null;
}

export function notificationParts(d: Digest, prefs: AgendaPrefs, t: TFunction) {
  const parts: string[] = [];
  if (d.morning) {
    if (d.today) parts.push(t("defaultAssistant.todayCount", { total: d.today }));
    if (d.tasks) parts.push(t("defaultAssistant.taskCount", { total: d.tasks }));
  }
  if (d.overview && prefs.overview) {
    if (d.overview.mail)
      parts.push(t("defaultAssistant.pendingMailCount", { total: d.overview.mail }));
    if (d.overview.running)
      parts.push(t("defaultAssistant.activeTeamCount", { total: d.overview.running }));
    if (d.overview.approvals)
      parts.push(t("defaultAssistant.approvalCount", { total: d.overview.approvals }));
  }
  if (d.overview?.news && prefs.news)
    parts.push(t("defaultAssistant.newsCounts", { total: d.overview.news }));
  if (d.soon) parts.push(t("defaultAssistant.soonCount", { total: d.soon }));
  if (d.incomplete?.length) parts.push(t("defaultAssistant.partialSummary"));
  return parts;
}
