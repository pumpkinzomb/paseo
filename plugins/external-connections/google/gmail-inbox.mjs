import { googleReadScopes, GoogleReadError } from "./rest.mjs";
import {
  assertWakeSettings,
  validateWake,
  configureWake,
  applyWakeFlags,
  planWakes,
  eventsFor,
  acknowledgeWake,
  labelIdPattern,
} from "./gmail-wake.mjs";

const entry = "paseo-gmail-inbox";
const origin = "https://gmail.googleapis.com/gmail/v1/users/me/";
const agentPattern = /^[\w-]{1,128}$/;
const cursorPattern = /^\d{1,32}$/;
const messagePattern = /^[\w-]{1,64}$/;
const MAX_AGENTS = 8;
// Eight maximum records with 24 opaque IDs each fit the native store's 16 KiB cap.
const MAX_PENDING = 24;
const MAX_PENDING_WITH_WAKE = 16;
const SAMPLE = 10;
const RECOVERY_LIST_LIMIT = 50;
const RECOVERY_MAX_PAGES = 2;
const normalize = (value) => value.normalize("NFKC").toLowerCase();
// A subject signal queues a review, not a claim about the actual deadline or status.
const actionSignal = /마감|신청|회신|확인 요청|승인|거절|중단|장애|수정 요청|deadline|action required|reply requested|application|interview|outage|decision|approval/u;

export function matchGmailRecommendation(mail, settings) {
  const text = normalize(`${mail.subject} ${mail.from}`);
  if (settings.muted.some((item) => text.includes(normalize(item)))) return null;
  const urgentSignal = actionSignal.test(normalize(mail.subject));
  const topic = settings.topics.find((item) => text.includes(normalize(item)));
  if (!topic && (settings.topics.length > 0 || !urgentSignal)) return null;
  return { ...(topic ? { topic } : {}), actionSignal: urgentSignal };
}

function failure(code) {
  return new GoogleReadError(code);
}
function cursor(value) {
  if (typeof value !== "string" || !cursorPattern.test(value))
    throw failure("INVALID_GOOGLE_RESPONSE");
  return value;
}
function agentKey(value) {
  if (typeof value !== "string" || !agentPattern.test(value))
    throw failure("INVALID_AGENT_ID");
  return value;
}
function cleanHeader(headers, key) {
  const header = Array.isArray(headers)
    ? headers.find(
        (row) =>
          row && typeof row.name === "string" && row.name.toLowerCase() === key
      )
    : undefined;
  return typeof header?.value === "string"
    ? header.value.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 320)
    : "";
}

/** Trusted adapter; persists cursors, opaque routing IDs and owner-authored settings only, never email headers. */
export function createGmailInbox({
  store,
  getAccessToken,
  request = fetch,
  clock = Date.now,
}) {
  let queue = Promise.resolve();
  function serialize(task) {
    const pending = queue.catch(() => {}).then(task);
    queue = pending;
    return pending;
  }
  async function read() {
    const raw = await store.read(entry);
    if (raw === null) return new Map();
    try {
      const state = JSON.parse(raw);
      if (!Array.isArray(state) || state.length > MAX_AGENTS) throw Error();
      return new Map(
        state.map(([id, value]) => {
          if (
            !value ||
            !Array.isArray(value.ids) ||
            value.ids.length > MAX_PENDING ||
            value.ids.some(
              (item) => typeof item !== "string" || !messagePattern.test(item)
            ) ||
            typeof value.gap !== "boolean"
          )
            throw Error();
          validateWake(value.wake, value.ids.length);
          return [
            agentKey(id),
            {
              cursor: cursor(value.cursor),
              ids: value.ids,
              gap: value.gap,
              ...(value.wake ? { wake: value.wake } : {}),
            },
          ];
        })
      );
    } catch {
      throw failure("GMAIL_ACCESS_STATE_UNAVAILABLE");
    }
  }
  function save(state) {
    if (!state.size) return store.delete(entry);
    const data = JSON.stringify([...state]);
    if (Buffer.byteLength(data) > 16384)
      throw failure("GMAIL_ACCESS_STATE_LIMIT");
    return store.write(entry, data);
  }
  function changed(next, current) {
    return JSON.stringify(next) !== JSON.stringify(current);
  }
  async function get(path, params, signal) {
    signal?.throwIfAborted();
    const token = await getAccessToken(googleReadScopes.gmail);
    signal?.throwIfAborted();
    if (typeof token !== "string" || !token || /[\r\n]/.test(token))
      throw failure("LOGIN_REQUIRED");
    const url = new URL(path, origin);
    url.search = params;
    try {
      const deadline = AbortSignal.timeout(10000);
      const response = await request(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.status === 404 && path === "history")
        throw failure("GMAIL_HISTORY_EXPIRED");
      if (response.status === 404 && path.startsWith("messages/")) return null;
      if (response.status === 401) throw failure("LOGIN_REQUIRED");
      if (response.status === 403) throw failure("PERMISSION_OR_API_DISABLED");
      if (response.status === 429) throw failure("RATE_LIMITED");
      if (!response.ok) throw failure("GOOGLE_REQUEST_FAILED");
      return await response.json();
    } catch (error) {
      // Never expose upstream response text, request headers, or URLs.
      if (error instanceof GoogleReadError) throw error;
      throw failure("GMAIL_NETWORK_OR_RESPONSE_ERROR");
    }
  }
  async function listInboxPage(limit, pageToken, signal) {
    const query = new URLSearchParams({
      labelIds: "INBOX",
      maxResults: String(limit),
      fields: "messages(id),nextPageToken",
    });
    if (pageToken) query.set("pageToken", pageToken);
    const page = await get("messages", query, signal);
    const ids = page?.messages ?? [];
    const next = page?.nextPageToken;
    if (!page || !Array.isArray(ids) || ids.length > limit ||
      ids.some((entry) => typeof entry?.id !== "string" || !messagePattern.test(entry.id)) ||
      (next !== undefined && (typeof next !== "string" || !next || next.length > 4096)))
      throw failure("INVALID_GOOGLE_RESPONSE");
    return { ids: [...new Set(ids.map((entry) => entry.id))], next };
  }
  async function readEnvelope(id, signal, priorityHint = false) {
    const query = new URLSearchParams({ format: "metadata" });
    query.append("metadataHeaders", "From");
    query.append("metadataHeaders", "Subject");
    query.set("fields", "payload(headers)");
    const message = await get(`messages/${id}`, query, signal);
    if (message === null) return null;
    return {
      id,
      from: cleanHeader(message?.payload?.headers, "from"),
      subject: cleanHeader(message?.payload?.headers, "subject"),
      ...(priorityHint ? { priorityHint: "owner-label" } : {}),
    };
  }
  async function findCurrentInboxMatches(ids, signal) {
    const missing = new Set(ids);
    const matches = [];
    let token;
    for (let page = 0; page < RECOVERY_MAX_PAGES && missing.size; page++) {
      const inbox = await listInboxPage(RECOVERY_LIST_LIMIT, token, signal);
      for (const id of inbox.ids) {
        if (missing.delete(id)) matches.push(id);
      }
      if (!inbox.next || inbox.next === token) break;
      token = inbox.next;
    }
    return matches;
  }
  function countsFor(attempted, envelopes, sample, filtered = 0, recovered = 0) {
    const withSubject = sample.filter((mail) => mail.subject.trim().length > 0).length;
    return {
      attempted, notFound: attempted - envelopes.length,
      returned: sample.length, withSubject, withoutSubject: sample.length - withSubject,
      filtered, recovered,
    };
  }
  async function baseline(signal) {
    return cursor(
      (await get("profile", "fields=historyId", signal))?.historyId
    );
  }
  async function matchLabel(id, labelId, signal) {
    const match = await get(
      `messages/${id}`,
      "format=minimal&fields=labelIds",
      signal
    );
    return (
      Array.isArray(match?.labelIds) &&
      match.labelIds.some((id) => id === labelId)
    );
  }
  async function findLabel(name, signal) {
    if (name === null) return null;
    const payload = await get("labels", "fields=labels(id,name,type)", signal);
    const matches = Array.isArray(payload?.labels)
      ? payload.labels.filter(
          (label) => label.type === "user" && label.name === name
        )
      : [];
    if (
      matches.length !== 1 ||
      typeof matches[0].id !== "string" ||
      !labelIdPattern.test(matches[0].id)
    )
      throw failure("GMAIL_URGENT_LABEL_NOT_FOUND");
    return matches[0].id;
  }
  async function sync(current, signal) {
    const since = current.cursor;
    const messageIds = new Set();
    let nextPage;
    let latest;
    let pages = 0;
    // Limit total work. Never advance the cursor after an incomplete window.
    try {
      do {
        if (++pages > 8) throw failure("GMAIL_HISTORY_LIMIT");
        const params = new URLSearchParams({
          startHistoryId: since,
          historyTypes: "messageAdded",
          labelId: "INBOX",
          maxResults: "100",
          fields: "historyId,nextPageToken,history(messagesAdded(message(id)))",
        });
        if (nextPage) params.set("pageToken", nextPage);
        const payload = await get("history", params, signal);
        latest = cursor(payload?.historyId);
        if (BigInt(latest) < BigInt(since))
          throw failure("INVALID_GOOGLE_RESPONSE");
        for (const change of payload.history ?? []) {
          for (const row of change.messagesAdded ?? []) {
            const messageId = row?.message?.id;
            if (
              typeof messageId !== "string" ||
              !messagePattern.test(messageId)
            )
              throw failure("INVALID_GOOGLE_RESPONSE");
            messageIds.add(messageId);
          }
        }
        nextPage = payload.nextPageToken;
        if (
          nextPage !== undefined &&
          (typeof nextPage !== "string" || nextPage.length > 4096)
        )
          throw failure("INVALID_GOOGLE_RESPONSE");
      } while (nextPage);
    } catch (error) {
      if (error?.code !== "GMAIL_HISTORY_EXPIRED") throw error;
      const rebased = { ...current, cursor: await baseline(signal), gap: true };
      if (rebased.wake) rebased.wake = planWakes(rebased.wake, true, clock());
      return rebased;
    }
    const allIds = [...new Set([...current.ids, ...messageIds])];
    const limit = current.wake ? MAX_PENDING_WITH_WAKE : MAX_PENDING;
    const ids = allIds.slice(-limit);
    let wake = current.wake;
    if (wake) {
      const matches = new Set();
      if (wake.labelId && messageIds.size) {
        const previouslyQueued = new Set(current.ids);
        const fresh = ids.filter((id) => !previouslyQueued.has(id));
        await Promise.all(
          fresh.map(async (id) => {
            try {
              if (await matchLabel(id, wake.labelId, signal)) matches.add(id);
            } catch (error) {
              if (!wake.reviewNew || signal?.aborted) throw error;
              // The boost is optional: inability to get labels must not hide arrivals.
            }
          })
        );
      }
      wake = applyWakeFlags(wake, current.ids, ids, matches, messageIds);
    }
    return {
      cursor: latest,
      ids,
      gap: current.gap || allIds.length > limit,
      ...(wake
        ? {
            wake: planWakes(
              wake,
              ids.length > 0 || current.gap || allIds.length > limit,
              clock()
            ),
          }
        : {}),
    };
  }
  function asStatus(state) {
    return [...state].map(([agentId, value]) => ({
      agentId,
      pending: value.ids.length,
      gap: value.gap,
      ...(value.wake
        ? {
            wake: {
              digest: value.wake.digest,
              reviewNew: value.wake.reviewNew === true,
              urgentLabel: value.wake.urgentLabel,
              ...(value.wake.recommendations
                ? { recommendations: value.wake.recommendations }
                : {}),
              uncertain: value.wake.uncertain === true,
            },
          }
        : {}),
    }));
  }
  return {
    async probe(signal) {
      // Validates the Gmail endpoint using profile historyId only. Never advances
      // an agent cursor or reads a message, subject, sender, or mailbox address.
      await baseline(signal);
    },
    list: () => serialize(async () => asStatus(await read())),
    allowed: (id) => serialize(async () => (await read()).has(agentKey(id))),
    clear: () => serialize(() => store.delete(entry)),
    change: (id, allowed, signal) =>
      serialize(async () => {
        const key = agentKey(id);
        const state = await read();
        if (allowed && !state.has(key)) {
          if (state.size >= MAX_AGENTS) throw failure("GMAIL_AGENT_LIMIT");
          // Baseline at grant time, not first use, so initial backlog stays private.
          const cursor = await baseline(signal);
          signal?.throwIfAborted();
          state.set(key, { cursor, ids: [], gap: false });
          await save(state);
        } else if (!allowed && state.delete(key)) {
          await save(state);
        }
        return asStatus(state);
      }),
    configureWake: (id, settings, signal) =>
      serialize(async () => {
        assertWakeSettings(settings);
        const key = agentKey(id);
        const state = await read();
        let current = state.get(key);
        if (!current) throw failure("GMAIL_AGENT_NOT_AUTHORIZED");
        // Never wake for mail that was already waiting before the owner enabled review.
        if (
          (settings.reviewNew === true && current.wake?.reviewNew !== true) ||
          (settings.urgentLabel &&
            settings.urgentLabel !== current.wake?.urgentLabel)
        )
          current = await sync(current, signal);
        const labelId =
          settings.urgentLabel &&
          settings.urgentLabel === current.wake?.urgentLabel
            ? current.wake.labelId
            : await findLabel(settings.urgentLabel, signal);
        const next = { ...current };
        if (!settings.digest && !labelId && !settings.reviewNew)
          delete next.wake;
        else {
          next.ids = current.ids.slice(-MAX_PENDING_WITH_WAKE);
          next.gap = current.gap || next.ids.length < current.ids.length;
          next.wake = configureWake(
            current.wake,
            settings,
            labelId,
            current.ids.length,
            clock()
          );
          next.wake = applyWakeFlags(
            next.wake,
            current.ids,
            next.ids,
            new Set()
          );
        }
        signal?.throwIfAborted();
        state.set(key, next);
        await save(state);
        return asStatus(state);
      }),
    wakes: () =>
      serialize(async () =>
        [...(await read())].flatMap(([id, record]) =>
          eventsFor(id, record.wake)
        )
      ),
    authorizedWake: (event) =>
      serialize(async () => {
        const wake = (await read()).get(agentKey(event.agentId))?.wake;
        return eventsFor(event.agentId, wake).some(
          (item) => item.kind === event.kind && item.eventId === event.eventId
        );
      }),
    settleWake: (event, outcome) =>
      serialize(async () => {
        if (outcome !== "accepted" && outcome !== "uncertain") return;
        const state = await read();
        const key = agentKey(event.agentId);
        const current = state.get(key);
        if (!current?.wake) return;
        const next = acknowledgeWake(current.wake, event);
        if (next === current.wake) return;
        state.set(key, {
          ...current,
          wake: {
            ...next,
            uncertain: current.wake.uncertain || outcome === "uncertain",
          },
        });
        await save(state);
      }),
    poll: (signal) =>
      serialize(async () => {
        const state = await read();
        for (const [key, current] of state) {
          signal?.throwIfAborted();
          const next = await sync(current, signal);
          signal?.throwIfAborted();
          if (changed(next, current)) {
            state.set(key, next);
            await save(state);
          }
        }
      }),
    check: (id, signal, kind, previewEvent, source, pageToken) =>
      serialize(async () => {
        const key = agentKey(id);
        const state = await read();
        const current = state.get(key);
        if (!current) throw failure("GMAIL_AGENT_NOT_AUTHORIZED");
        if (source === "current-inbox") {
          // Direct owner-requested checks do not advance or consume the arrivals queue.
          if (pageToken !== undefined && (typeof pageToken !== "string" ||
            !pageToken || pageToken.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(pageToken))) {
            throw failure("INVALID_GOOGLE_RESPONSE");
          }
          const page = await listInboxPage(SAMPLE, pageToken, signal);
          let recovered = 0;
          const sample = (await Promise.all(
            page.ids.map(async (messageId) => {
              const first = await readEnvelope(messageId, signal);
              if (first) return first;
              // The current list confirmed this exact ID. Retry once rather than
              // treating a transient detail lookup failure as a title-less mail.
              const second = await readEnvelope(messageId, signal);
              if (second) recovered++;
              return second;
            })
          )).filter(Boolean);
          signal?.throwIfAborted();
          return {
            source,
            gap: false,
            checkedCount: page.ids.length,
            remaining: 0,
            moreInInbox: Boolean(page.next && page.next !== pageToken),
            ...(page.next && page.next !== pageToken ? { nextPageToken: page.next } : {}),
            counts: countsFor(page.ids.length, sample, sample, 0, recovered),
            sample,
          };
        }
        if (previewEvent && (!current.wake?.recommendations || !eventsFor(key, current.wake)
          .some((event) => event.kind === kind && event.eventId === previewEvent)))
          return { recommendationCandidate: false };
        const next = previewEvent ? current : await sync(current, signal);
        const preferences = kind ? next.wake?.recommendations : undefined;
        // Persist the sync before loading envelopes, but leave queued IDs in place
        // if an upstream failure or cancellation prevents delivering the batch.
        if (changed(next, current)) {
          state.set(key, next);
          await save(state);
        }
        const position = new Map(next.ids.map((id, index) => [id, index]));
        const boosted = (id) => next.wake?.boost?.[position.get(id)] === "1";
        const eligible =
          kind === "urgent"
            ? next.ids
                .filter((_id, index) =>
                  ["1", "2"].includes(next.wake?.flags[index])
                )
                .sort(
                  (left, right) =>
                    Number(boosted(right)) - Number(boosted(left))
                )
            : next.ids;
        const candidates = (previewEvent || preferences) ? eligible : eligible.slice(0, SAMPLE);
        const first = await Promise.all(
          candidates.map((id) => readEnvelope(id, signal, boosted(id)))
        );
        const missing = candidates.filter((_, index) => first[index] === null);
        let recovered = [];
        if (missing.length) {
          // The history cursor can reference a currently missing message. Only
          // reread exact IDs confirmed in the live inbox; never substitute a
          // different message or expand the Lead's automatic mail scope.
          const retryIds = await findCurrentInboxMatches(missing, signal);
          recovered = (await Promise.all(
            retryIds.map((id) => readEnvelope(id, signal, boosted(id)))
          )).filter(Boolean);
        }
        const recoveredById = new Map(recovered.map((mail) => [mail.id, mail]));
        const envelopes = first.map((mail, index) => mail ?? recoveredById.get(candidates[index]))
          .filter(Boolean);
        signal?.throwIfAborted();
        const matching = preferences
          ? envelopes.flatMap((mail) => {
              const recommendation = matchGmailRecommendation(mail, preferences);
              return recommendation && (kind !== "urgent" || recommendation.actionSignal)
                ? [{ ...mail, recommendation }]
                : [];
            }).sort((a, b) => Number(b.recommendation.actionSignal) - Number(a.recommendation.actionSignal))
          : envelopes;
        if (previewEvent) return { recommendationCandidate: matching.length > 0 || (kind === "digest" && next.gap) };
        const sample = matching.slice(0, SAMPLE);
        const unreported = new Set(matching.slice(SAMPLE).map((mail) => mail.id));
        const ids = preferences && kind === "urgent"
          ? sample.map((mail) => mail.id)
          : candidates.filter((id) => !unreported.has(id));
        const processed = new Set(ids);
        // In all-mail review mode, an early triage must not empty the morning digest.
        const preserveDigest =
          kind === "urgent" && next.wake?.reviewNew && next.wake.digest && !preferences;
        const remaining = preserveDigest
          ? next.ids
          : next.ids.filter((mailId) => !processed.has(mailId));
        if (ids.length || (next.gap && kind !== "urgent")) {
          const gap = kind === "urgent" && next.gap;
          let wake = next.wake
            ? applyWakeFlags(next.wake, next.ids, remaining, new Set())
            : undefined;
          if (wake && preserveDigest)
            wake.flags = remaining
              .map((mailId, index) =>
                processed.has(mailId) ? "3" : wake.flags[index]
              )
              .join("");
          if (wake)
            wake = planWakes(wake, remaining.length > 0 || gap, clock());
          state.set(key, {
            cursor: next.cursor,
            ids: remaining,
            gap,
            ...(wake ? { wake } : {}),
          });
          await save(state);
        }
        return {
          gap: next.gap,
          checkedCount: Math.min(ids.length, SAMPLE),
          counts: countsFor(candidates.length, envelopes, sample,
            envelopes.length - matching.length, recovered.length),
          remaining: preferences ? matching.length - sample.length : eligible.length - ids.length,
          sample,
        };
      }),
  };
}
