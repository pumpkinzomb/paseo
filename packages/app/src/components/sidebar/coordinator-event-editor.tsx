import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { StyleSheet } from "react-native-unistyles";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { Button } from "@/components/ui/button";
import { getDesktopHost } from "@/desktop/host";
import { dayKey, agendaChanged } from "./coordinator-agenda";

interface EventTarget {
  version?: string;
  title: string;
  start: number;
  end: number;
}
interface Props {
  calendar: string;
  google: boolean;
  event?: EventTarget;
}
export function localTime(ms: number) {
  const date = new Date(ms);
  return dayKey(date) + " " + date.toTimeString().slice(0, 5);
}
export function parseTime(text: string) {
  const time = Date.parse(text.replace(" ", "T"));
  return Number.isFinite(time) && localTime(time) === text ? time : NaN;
}
export function preserveTime(text: string, original?: number) {
  return original !== undefined && text === localTime(original) ? original : parseTime(text);
}
export function EventEditor(props: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  return open ? (
    <Form {...props} close={close} />
  ) : (
    <Button variant="outline" onPress={show}>
      {t(props.event ? "defaultAssistant.editEvent" : "defaultAssistant.addEvent")}
    </Button>
  );
}
function Form({ event, calendar, google, close }: Props & { close: () => void }) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [title, setTitle] = useState(event?.title ?? "");
  const [start, setStart] = useState(() => localTime(event?.start ?? Date.now() + 3600000));
  const [end, setEnd] = useState(() => localTime(event?.end ?? Date.now() + 7200000));
  const [confirm, setConfirm] = useState(false);
  const details = {
    calendar,
    title: title.trim(),
    start: preserveTime(start, event?.start),
    end: preserveTime(end, event?.end),
  };
  const valid = !!details.title && details.start < details.end && details.end > Date.now();
  const change = useMutation({
    retry: false,
    mutationFn: async (remove: boolean) => {
      const host = getDesktopHost();
      const write = google ? host?.googleCalendar : host?.calendarBrief;
      if (event && !event.version) throw Error("Missing version");
      if (!write) throw Error("Unavailable");
      let result: unknown;
      if (remove && event)
        result = await write({ action: "delete", version: event.version!, calendar });
      else if (event)
        result = await write({ action: "update", version: event.version!, ...details });
      else result = await write({ action: "create", ...details });
      if (
        !result ||
        typeof result !== "object" ||
        !("status" in result) ||
        result.status !== "saved"
      )
        throw Error("Save failed");
    },
    onSuccess: () => {
      window.dispatchEvent(new Event(agendaChanged));
      close();
    },
    onSettled: () => cache.invalidateQueries({ queryKey: ["local-calendar-events"] }),
  });
  const { mutate, isPending } = change;
  const save = useCallback(() => mutate(false), [mutate]);
  const remove = useCallback(() => {
    if (confirm) mutate(true);
    else setConfirm(true);
  }, [confirm, mutate]);
  return (
    <View style={styles.box}>
      <Field label={t("defaultAssistant.eventName")}>
        <FormTextInput
          initialValue={title}
          editable={!isPending}
          maxLength={180}
          onChangeText={setTitle}
        />
      </Field>
      <Field label={t("defaultAssistant.eventStart")}>
        <FormTextInput initialValue={start} editable={!isPending} onChangeText={setStart} />
      </Field>
      <Field label={t("defaultAssistant.eventEnd")}>
        <FormTextInput initialValue={end} editable={!isPending} onChangeText={setEnd} />
      </Field>
      <Text style={styles.info}>
        {t(change.error ? "defaultAssistant.eventFailed" : "defaultAssistant.eventTimeHint")}
      </Text>
      <Button disabled={!valid || isPending || confirm} onPress={save}>
        {t("defaultAssistant.saveEvent")}
      </Button>
      {event && (
        <Button variant="outline" disabled={isPending} onPress={remove}>
          {t(confirm ? "defaultAssistant.confirmEventDelete" : "defaultAssistant.deleteEvent")}
        </Button>
      )}
      <Button variant="outline" disabled={isPending} onPress={close}>
        {t("common.actions.cancel")}
      </Button>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  box: { gap: 8 },
  info: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
