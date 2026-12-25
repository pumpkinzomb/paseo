import { expect, it, vi } from "vitest";
import { agendaPrefs, dayKey } from "./coordinator-agenda";
import { checkAgenda, watchState } from "./coordinator-agenda-watch";
const now = new Date(2026, 3, 12, 8, 5).getTime();
const calendar = "a".repeat(64);
const prefs = agendaPrefs.parse({
  calendars: [calendar],
  history: true,
  done: [],
  reminders: true,
});
const event = {
  calendar,
  id: "b".repeat(64),
  title: "Private title",
  start: now + 900000,
  end: now + 1800000,
  day: dayKey(new Date(now)),
  allDay: false,
};
function setup() {
  return {
    mac: vi.fn(async () => ({ status: "ready", partial: false, events: [event] })),
    google: vi.fn(),
    due: vi.fn(async () => ({ count: 2, appointments: [] as { id: string; start: number }[] })),
    current: vi.fn(async () => true),
    notify: vi.fn(async () => true),
    save: vi.fn(async () => {}),
  };
}
it("combines morning and upcoming counts, persisting no private content across restart", async () => {
  const checks = setup();
  const state = watchState.parse(await checkAgenda(prefs, undefined, checks, now));
  expect(checks.notify).toHaveBeenCalledWith({ morning: true, today: 1, tasks: 2, soon: 1 });
  expect(JSON.stringify(state)).not.toContain(event.title);
  await checkAgenda(prefs, state, checks, now + 100);
  expect(checks.mac).toHaveBeenCalledTimes(1);
  await checkAgenda(prefs, state, checks, now + 300000);
  expect(checks.notify).toHaveBeenCalledTimes(1);
  expect(checks.due).toHaveBeenCalledTimes(2);
  expect(checks.google).not.toHaveBeenCalled();
});
it("defaults to reminders for old and new preferences and remembers an explicit opt-out across source changes", () => {
  const empty = agendaPrefs.parse({ history: false, calendars: [], done: [] });
  expect(empty.reminders).toBe(true);
  expect(agendaPrefs.parse({ ...prefs, reminders: undefined }).reminders).toBe(true);
  const disabled = agendaPrefs.parse({ ...empty, reminders: false });
  expect(agendaPrefs.parse({ ...disabled, history: true }).reminders).toBe(false);
});
it("respects opt-out and cancels an in-flight notification on disconnect", async () => {
  const checks = setup();
  await checkAgenda({ ...prefs, reminders: false }, undefined, checks, now);
  await checkAgenda({ ...prefs, history: false, calendars: [] }, undefined, checks, now);
  expect(checks.mac).not.toHaveBeenCalled();
  checks.current.mockResolvedValue(false);
  await checkAgenda(prefs, undefined, checks, now);
  expect(checks.notify).not.toHaveBeenCalled();
  expect(checks.due).not.toHaveBeenCalled();
});
it("reports failed sources, keeps healthy ones and retries rejected delivery on the next interval", async () => {
  const checks = setup();
  checks.notify.mockResolvedValueOnce(false);
  checks.google.mockRejectedValue(Error("private"));
  const both = { ...prefs, google: [calendar] };
  const state = await checkAgenda(both, undefined, checks, now);
  expect(state?.issues).toEqual(["google", "notification"]);
  const next = await checkAgenda(both, state, checks, now + 300000);
  expect(next?.sent).toHaveLength(1);
  expect(checks.notify).toHaveBeenCalledTimes(2);
});
it("catches up after sleep without replaying expired events", async () => {
  const checks = setup();
  const state = await checkAgenda(prefs, undefined, checks, now + 6 * 3600000);
  expect(checks.notify).toHaveBeenCalledWith({ morning: true, tasks: 2, today: 0, soon: 0 });
  await checkAgenda(prefs, state, checks, now + 7 * 3600000);
  expect(checks.notify).toHaveBeenCalledTimes(1);
});

it("combines an overview without timed events once per morning", async () => {
  const checks = {
    ...setup(),
    overview: vi.fn(async () => ({ mail: 2, news: 3, approvals: 1, running: 0, partial: true })),
  };
  const all = { ...prefs, calendars: [], history: false, overview: true, news: true };
  const state = await checkAgenda(all, undefined, checks, now);
  expect(state?.issues).toEqual(["overview"]);
  expect(checks.notify).toHaveBeenCalledWith(
    expect.objectContaining({
      morning: true,
      overview: expect.objectContaining({ mail: 2, news: 3, approvals: 1 }),
    }),
  );
  await checkAgenda(all, state, checks, now + 300000);
  expect(checks.overview).toHaveBeenCalledTimes(1);
  expect(checks.due).not.toHaveBeenCalled();
});

it("releases the pending reservation if the host disconnects between save and IPC", async () => {
  const checks = setup();
  checks.current
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  const interrupted = await checkAgenda(prefs, undefined, checks, now);
  expect(checks.notify).not.toHaveBeenCalled();
  expect(interrupted?.sent).toEqual([]);
  expect(interrupted?.morning).toBe("");
  const successful = await checkAgenda(prefs, interrupted, checks, now + 1000);
  await checkAgenda(prefs, successful, checks, now + 301000);
  expect(checks.notify).toHaveBeenCalledTimes(1);
});
it("limits unavailable morning lookups to three attempts and recovers the next day", async () => {
  const checks = { ...setup(), overview: vi.fn().mockRejectedValue(Error("offline")) };
  const settings = { ...prefs, calendars: [], history: false, overview: true };
  let last;
  for (let i = 0; i < 10; i++) last = await checkAgenda(settings, last, checks, now + i * 300000);
  expect(checks.overview).toHaveBeenCalledTimes(3);
  expect(checks.notify).not.toHaveBeenCalled();
  await checkAgenda(settings, last, checks, new Date(2026, 3, 13, 8, 5).getTime());
  expect(checks.overview).toHaveBeenCalledTimes(4);
});
it("flags unavailable sources instead of sending a complete summary", async () => {
  const checks = setup();
  checks.google.mockRejectedValue(new Error("offline"));
  await checkAgenda({ ...prefs, google: [calendar] }, undefined, checks, now);
  expect(checks.notify).toHaveBeenCalledWith(
    expect.objectContaining({ incomplete: ["google"], tasks: 2 }),
  );
});

it("follows up only once and only for outstanding commitments", async () => {
  const checks = setup();
  const morning = await checkAgenda(prefs, undefined, checks, now);
  const evening = now + 9 * 3600000;
  const state = await checkAgenda(prefs, morning, checks, evening);
  await checkAgenda(prefs, state, checks, evening + 300000);
  expect(checks.notify).toHaveBeenCalledTimes(2);
  checks.due.mockResolvedValue({ count: 0, appointments: [] });
  await checkAgenda(prefs, morning, checks, evening);
  expect(checks.notify).toHaveBeenCalledTimes(2);
});
it("alerts for a conversation appointment after the digest without a calendar", async () => {
  const checks = setup();
  const settings = { ...prefs, calendars: [] };
  const morning = await checkAgenda(settings, undefined, checks, now);
  const start = now + 3600000;
  checks.due.mockResolvedValue({ count: 1, appointments: [{ id: "task/x", start }] });
  const state = await checkAgenda(settings, morning, checks, start - 900000);
  await checkAgenda(settings, state, checks, start - 300000);
  expect(checks.notify).toHaveBeenLastCalledWith({ morning: false, tasks: 0, today: 0, soon: 1 });
  expect(checks.notify).toHaveBeenCalledTimes(2);
});
