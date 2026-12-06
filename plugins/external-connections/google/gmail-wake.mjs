import { randomBytes } from "node:crypto";

const token = () => randomBytes(12).toString("hex");
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
export const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const labelIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const validToken = (id) => typeof id === "string" && /^[a-f0-9]{24}$/.test(id);

export function localClock(now, timezone) {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const byType = Object.fromEntries(
    format.formatToParts(new Date(now)).map((p) => [p.type, p.value])
  );
  return {
    date: `${byType.year}-${byType.month}-${byType.day}`,
    time: `${byType.hour}:${byType.minute}`,
  };
}

export function assertWakeSettings(input) {
  if (!input || typeof input !== "object")
    throw new Error("GMAIL_WAKE_SETTINGS_INVALID");
  if (input.reviewNew !== undefined && typeof input.reviewNew !== "boolean")
    throw new Error("GMAIL_WAKE_SETTINGS_INVALID");
  if (input.recommendations !== undefined) {
    const settings = input.recommendations;
    if (
      !settings ||
      Object.keys(settings).length !== 2 ||
      Buffer.byteLength(JSON.stringify(settings)) > 300 ||
      ![settings.topics, settings.muted].every(
        (list) =>
          Array.isArray(list) &&
          list.length <= 3 &&
          list.every((phrase) =>
            typeof phrase === "string" && phrase === phrase.trim() &&
            phrase.length >= 2 && phrase.length <= 40 && !/[\p{Cc}\p{Cf}]/u.test(phrase)
          )
      )
    ) throw new Error("GMAIL_WAKE_SETTINGS_INVALID");
  }
  if (input.digest !== null) {
    if (
      typeof input.digest?.time !== "string" ||
      !timePattern.test(input.digest.time) ||
      typeof input.digest.timezone !== "string" ||
      input.digest.timezone.length > 48
    )
      throw new Error("GMAIL_WAKE_SETTINGS_INVALID");
    localClock(Date.now(), input.digest.timezone);
  }
  if (
    input.urgentLabel !== null &&
    (typeof input.urgentLabel !== "string" ||
      input.urgentLabel.length > 64 ||
      !input.urgentLabel.trim() ||
      /[\p{Cc}\p{Cf}]/u.test(input.urgentLabel))
  )
    throw new Error("GMAIL_WAKE_SETTINGS_INVALID");
}

export function validateWake(wake, count) {
  if (wake === undefined) return;
  assertWakeSettings(wake);
  if (
    (wake.urgentLabel === null
      ? wake.labelId !== null
      : typeof wake.labelId !== "string" ||
        !labelIdPattern.test(wake.labelId)) ||
    typeof wake.flags !== "string" ||
    wake.flags.length !== count ||
    /[^0123]/.test(wake.flags) ||
    (wake.boost !== undefined &&
      (typeof wake.boost !== "string" ||
        wake.boost.length !== count ||
        /[^01]/.test(wake.boost))) ||
    (wake.last !== null &&
      (typeof wake.last !== "string" || !datePattern.test(wake.last))) ||
    (wake.digestEvent !== null &&
      (!validToken(wake.digestEvent?.id) ||
        !datePattern.test(wake.digestEvent?.date))) ||
    (wake.urgentEvent !== null && !validToken(wake.urgentEvent)) ||
    (wake.uncertain !== undefined && typeof wake.uncertain !== "boolean")
  )
    throw new Error("GMAIL_WAKE_STATE_INVALID");
}

export function configureWake(previous, settings, labelId, count, now) {
  const digest = settings.digest;
  let last = previous?.digest ? previous.last : null;
  if (digest && !previous?.digest) {
    const current = localClock(now, digest.timezone);
    if (current.time >= digest.time) last = current.date;
  }
  const reviewNew = settings.reviewNew === true;
  // A boost-only edit does not change which arrivals a Lead may review.
  const sameUrgent =
    Boolean(previous) &&
    ((reviewNew && previous.reviewNew === true) ||
      (!reviewNew &&
        previous.reviewNew !== true &&
        labelId !== null &&
        previous.labelId === labelId));
  const sameBoost = sameUrgent && previous.labelId === labelId;
  const sameCriteria =
    JSON.stringify(previous?.recommendations ?? null) ===
    JSON.stringify(settings.recommendations ?? null);
  const sameDigest =
    digest &&
    previous?.digest?.time === digest.time &&
    previous.digest.timezone === digest.timezone;
  return {
    digest,
    reviewNew,
    urgentLabel: settings.urgentLabel,
    ...(settings.recommendations ? { recommendations: settings.recommendations } : {}),
    labelId,
    flags: sameUrgent ? previous.flags : "0".repeat(count),
    boost: sameBoost ? previous.boost ?? "0".repeat(count) : "0".repeat(count),
    last: digest ? last : null,
    digestEvent: sameDigest && sameCriteria ? previous?.digestEvent ?? null : null,
    urgentEvent: sameUrgent && sameCriteria ? previous.urgentEvent : null,
    uncertain: false,
  };
}

export function applyWakeFlags(
  wake,
  previousIds,
  ids,
  matches,
  arrivals = new Set()
) {
  const old = new Map(
    previousIds.map((id, i) => [id, [wake.flags[i], wake.boost?.[i]]])
  );
  const flags = ids
    .map(
      (id) =>
        old.get(id)?.[0] ??
        (matches.has(id) || (wake.reviewNew && arrivals.has(id)) ? "1" : "0")
    )
    .join("");
  const boost = ids
    .map((id) => old.get(id)?.[1] ?? (matches.has(id) ? "1" : "0"))
    .join("");
  return { ...wake, flags, boost };
}

export function planWakes(wake, hasMail, now) {
  const next = { ...wake };
  if (next.flags.includes("1") && (next.reviewNew || next.labelId))
    next.urgentEvent ??= token();
  else next.urgentEvent = null;
  if (next.digest && !next.digestEvent) {
    const { date, time } = localClock(now, next.digest.timezone);
    // A different timezone may move backwards; do not repeat an accepted day.
    if ((!next.last || date > next.last) && time >= next.digest.time) {
      if (hasMail) next.digestEvent = { id: token(), date };
      else next.last = date;
    }
  }
  if (!hasMail && next.digestEvent) {
    next.last = next.digestEvent.date;
    next.digestEvent = null;
  }
  return next;
}

export function eventsFor(agentId, wake) {
  if (!wake) return [];
  return [
    ...(wake.urgentEvent
      ? [{ agentId, kind: "urgent", eventId: wake.urgentEvent }]
      : []),
    ...(wake.digestEvent
      ? [{ agentId, kind: "digest", eventId: wake.digestEvent.id }]
      : []),
  ];
}

export function acknowledgeWake(wake, event) {
  if (event.kind === "urgent" && wake.urgentEvent === event.eventId)
    return {
      ...wake,
      urgentEvent: null,
      flags: wake.flags.replaceAll("1", "2"),
    };
  if (event.kind === "digest" && wake.digestEvent?.id === event.eventId)
    return { ...wake, last: wake.digestEvent.date, digestEvent: null };
  return wake;
}
