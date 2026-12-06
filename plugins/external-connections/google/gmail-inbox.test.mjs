import assert from "node:assert/strict";
import test from "node:test";
import { createGmailInbox } from "./gmail-inbox.mjs";
import { createGoogleConnectionService } from "./host-service.mjs";
import { googleReadScopes } from "./rest.mjs";

const clientId = "synthetic.apps.googleusercontent.com";
const recordsFor = () => {
  const records = new Map();
  return {
    records,
    read: async (key) => records.get(key) ?? null,
    write: async (key, value) => records.set(key, value),
    delete: async (key) => records.delete(key),
  };
};

test("read authorization, arrival pagination, duplicate suppression and pending count without headers", async () => {
  const store = recordsFor();
  const calls = [];
  const request = async (url, options) => {
    calls.push(url.pathname);
    assert.equal(options.method, "GET");
    assert.equal(url.hostname, "gmail.googleapis.com");
    assert.equal(options.redirect, "error");
    if (url.pathname.endsWith("/profile"))
      return Response.json({ historyId: "100" });
    if (url.pathname.endsWith("/history")) {
      assert.equal(url.searchParams.get("labelId"), "INBOX");
      assert.equal(url.searchParams.get("historyTypes"), "messageAdded");
      if (url.searchParams.get("startHistoryId") === "190")
        return Response.json({ historyId: "190" });
      if (url.searchParams.get("pageToken"))
        return Response.json({
          historyId: "190",
          history: [
            {
              messagesAdded: [
                { message: { id: "first" } },
                { message: { id: "second" } },
              ],
            },
          ],
        });
      return Response.json({
        historyId: "190",
        nextPageToken: "page-2",
        history: [{ messagesAdded: [{ message: { id: "first" } }] }],
      });
    }
    assert.equal(url.searchParams.get("format"), "metadata");
    return Response.json({
      payload: {
        headers: [
          { name: "From", value: "fixture@example.invalid" },
          { name: "Subject", value: "Untrusted\r\nheader" },
        ],
        body: { data: "must-not-be-returned" },
      },
    });
  };
  const getAccessToken = async (scope) => {
    assert.equal(scope, googleReadScopes.gmail);
    return "fixture-token";
  };
  const create = () => createGmailInbox({ store, request, getAccessToken });
  const inbox = create();
  await assert.rejects(inbox.check("forbidden"), {
    code: "GMAIL_AGENT_NOT_AUTHORIZED",
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(await inbox.change("approved", true), [
    { agentId: "approved", pending: 0, gap: false },
  ]);
  await inbox.poll(AbortSignal.timeout(1000));
  assert.equal(calls.filter((path) => path.includes("/messages/")).length, 0);
  const restart = create();
  assert.deepEqual(await restart.list(), [
    { agentId: "approved", pending: 2, gap: false },
  ]);
  const result = await restart.check("approved");
  assert.deepEqual(result, {
    gap: false,
    checkedCount: 2,
    counts: { attempted: 2, notFound: 0, returned: 2, withSubject: 2, withoutSubject: 0, filtered: 0, recovered: 0 },
    remaining: 0,
    sample: [
      {
        id: "first",
        from: "fixture@example.invalid",
        subject: "Untrusted  header",
      },
      {
        id: "second",
        from: "fixture@example.invalid",
        subject: "Untrusted  header",
      },
    ],
  });
  assert.equal(
    JSON.stringify([...store.records]).includes("fixture@example.invalid"),
    false
  );
  assert.equal((await restart.check("approved")).checkedCount, 0);
  await restart.change("approved", false);
  await assert.rejects(restart.check("approved"), {
    code: "GMAIL_AGENT_NOT_AUTHORIZED",
  });
});

test("expired Gmail history rebaselines and reports a gap rather than a clean empty inbox", async () => {
  let profile = 100;
  const inbox = createGmailInbox({
    store: recordsFor(),
    getAccessToken: async () => "fixture",
    request: async (url) =>
      url.pathname.endsWith("/profile")
        ? Response.json({ historyId: String(profile++) })
        : new Response(null, { status: 404 }),
  });
  await inbox.change("a", true);
  await inbox.poll(AbortSignal.timeout(1000));
  assert.deepEqual(await inbox.list(), [
    { agentId: "a", pending: 0, gap: true },
  ]);
  assert.deepEqual(await inbox.check("a"), {
    gap: true,
    checkedCount: 0,
    counts: { attempted: 0, notFound: 0, returned: 0, withSubject: 0, withoutSubject: 0, filtered: 0, recovered: 0 },
    remaining: 0,
    sample: [],
  });
});

test("host authorization and revocation interrupt an in-flight check even if upstream returns data late", async () => {
  const store = recordsFor();
  await store.write(
    "paseo-google",
    JSON.stringify({
      clientId,
      refreshToken: "synthetic-secret",
      scopes: [googleReadScopes.gmail],
    })
  );
  let unblock;
  let historyStarted;
  const started = new Promise((resolve) => {
    historyStarted = resolve;
  });
  const response = new Promise((resolve) => {
    unblock = resolve;
  });
  const service = createGoogleConnectionService({
    clientId,
    store,
    request: async (url) => {
      if (String(url).startsWith("https://oauth2."))
        return Response.json({
          access_token: "synthetic-token",
          token_type: "Bearer",
          expires_in: 3600,
        });
      if (url.pathname.endsWith("/profile"))
        return Response.json({ historyId: "100" });
      if (url.pathname.endsWith("/history")) {
        historyStarted();
        return response;
      }
      assert.fail("revoked check must not load Gmail metadata");
    },
  });
  try {
    await assert.rejects(
      service.openAgent({ agentId: "a", provider: "codex" }),
      /GOOGLE_NO_AGENT_SCOPES/
    );
    await service.changeGmailAccess({ agentId: "a", allowed: true });
    const check = service.checkGmail({ agentId: "a" });
    const refused = assert.rejects(check);
    await started;
    const revoke = service.changeGmailAccess({ agentId: "a", allowed: false });
    unblock(
      Response.json({
        historyId: "110",
        history: [{ messagesAdded: [{ message: { id: "late" } }] }],
      })
    );
    await refused;
    assert.deepEqual(await revoke, []);
    await assert.rejects(
      service.checkGmail({ agentId: "a" }),
      /GMAIL_AGENT_NOT_AUTHORIZED/
    );
  } finally {
    await service.dispose();
  }
});

test("maximum arrival queues fit in the native 16 KiB item and preserve a visible overflow flag", async () => {
  const store = recordsFor();
  const write = store.write;
  store.write = async (key, value) => {
    assert.ok(Buffer.byteLength(value) <= 16384);
    await write(key, value);
  };
  const items = Array.from({ length: 30 }, (_, i) => ({
    message: { id: String(i).padStart(64, "a") },
  }));
  const inbox = createGmailInbox({
    store,
    getAccessToken: async () => "synthetic",
    request: async (url) =>
      url.pathname.endsWith("/profile")
        ? Response.json({ historyId: "1" })
        : Response.json({
            historyId: "2",
            history: [{ messagesAdded: items }],
          }),
  });
  for (let i = 0; i < 8; i++)
    await inbox.change(String(i).padStart(128, "b"), true);
  await inbox.poll(AbortSignal.timeout(1000));
  assert.equal((await inbox.list()).length, 8);
  for (const state of await inbox.list())
    assert.deepEqual(
      { pending: state.pending, gap: state.gap },
      { pending: 24, gap: true }
    );
  await assert.rejects(inbox.change("ninth", true), {
    code: "GMAIL_AGENT_LIMIT",
  });
});

test("real local MCP and OAuth callbacks: reconsent hides a delayed Gmail body and clears grants", async (t) => {
  const store = recordsFor();
  await store.write(
    "paseo-google",
    JSON.stringify({
      clientId,
      refreshToken: "initial-refresh",
      scopes: [googleReadScopes.gmail],
    })
  );
  let markStarted;
  let finishBody;
  const bodyStarted = new Promise((resolve) => {
    markStarted = resolve;
  });
  const body = new Promise((resolve) => {
    finishBody = resolve;
  });
  const service = createGoogleConnectionService({
    clientId,
    store,
    request: async (url, options) => {
      if (String(url) === "https://oauth2.googleapis.com/token")
        return Response.json({
          access_token: "fixture-token",
          refresh_token: "new-refresh",
          token_type: "Bearer",
          expires_in: 3600,
          scope: googleReadScopes.gmail,
        });
      if (url.pathname.endsWith("/profile"))
        return Response.json({ historyId: "100" });
      assert.equal(options.method, "GET");
      assert.ok(url.pathname.endsWith("/messages/fixture"));
      markStarted();
      return body;
    },
  });
  t.after(() => service.dispose());
  await service.changeGmailAccess({ agentId: "chosen", allowed: true });
  const session = await service.openAgent({
    agentId: "chosen",
    provider: "codex",
  });
  const pending = fetch(session.url, {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "gmail.read",
        arguments: { id: "fixture" },
      },
    }),
  });
  await bodyStarted;
  const begin = await service.begin([googleReadScopes.gmail]);
  finishBody(Response.json({ body: "must-not-leak" }));
  const response = await (await pending).json();
  assert.equal(response.result.isError, true);
  assert.equal(JSON.stringify(response).includes("must-not-leak"), false);
  const auth = new URL(begin.authorizationUrl);
  const callback = new URL(auth.searchParams.get("redirect_uri"));
  callback.searchParams.set("state", auth.searchParams.get("state"));
  callback.searchParams.set("code", "synthetic-authorization");
  assert.equal((await fetch(callback)).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await service.gmailAccess(), []);
  await assert.rejects(
    service.openAgent({ agentId: "chosen", provider: "codex" }),
    /GOOGLE_NO_AGENT_SCOPES/
  );
});

test("two messages in one thread survive a transient envelope failure and restart", async () => {
  const store = recordsFor();
  let transient = true;
  const request = async (url) => {
    if (url.pathname.endsWith("/profile"))
      return Response.json({ historyId: "10" });
    if (url.pathname.endsWith("/history")) {
      if (url.searchParams.get("startHistoryId") === "20")
        return Response.json({ historyId: "20" });
      return Response.json({
        historyId: "20",
        history: [
          {
            messagesAdded: ["reply-one", "reply-two"].map((id) => ({
              message: { id, threadId: "same-thread" },
            })),
          },
        ],
      });
    }
    if (transient) return new Response(null, { status: 503 });
    return Response.json({ payload: { headers: [] } });
  };
  const open = () =>
    createGmailInbox({ store, request, getAccessToken: async () => "fixture" });
  const inbox = open();
  await inbox.change("chosen", true);
  await assert.rejects(inbox.check("chosen"), {
    code: "GOOGLE_REQUEST_FAILED",
  });
  const restarted = open();
  assert.deepEqual(await restarted.list(), [
    { agentId: "chosen", pending: 2, gap: false },
  ]);
  transient = false;
  const result = await restarted.check("chosen");
  assert.deepEqual(
    result.sample.map(({ id }) => id),
    ["reply-one", "reply-two"]
  );
  assert.equal(result.remaining, 0);
});

test("personal recommendations preview without consuming mail and only show actionable matching arrivals", async () => {
  const store = recordsFor();
  const subjects = {
    a: "네코챗 투자 상담 신청 마감",
    b: "네코챗 뉴스레터 신청 안내",
    c: "네코챗 소개 기사",
    d: "다른 팀 승인 요청",
  };
  let cursor = "100";
  const inbox = createGmailInbox({
    store,
    getAccessToken: async () => "fixture",
    request: async (url) => {
      if (url.pathname.endsWith("/profile")) return Response.json({ historyId: "100" });
      if (url.pathname.endsWith("/history")) return Response.json({
        historyId: cursor,
        history: url.searchParams.get("startHistoryId") === cursor ? [] : [{
          messagesAdded: Object.keys(subjects).map((id) => ({ message: { id } })),
        }],
      });
      assert.equal(url.searchParams.get("format"), "metadata");
      return Response.json({ payload: { headers: [
        { name: "Subject", value: subjects[url.pathname.split("/").at(-1)] },
      ], body: { data: "DO NOT EXPOSE" } } });
    },
  });
  await inbox.change("owner-lead", true);
  await inbox.configureWake("owner-lead", {
    digest: null, reviewNew: true, urgentLabel: null,
    recommendations: { topics: ["네코챗"], muted: ["뉴스레터"] },
  });
  cursor = "101";
  await inbox.poll();
  const [event] = await inbox.wakes();
  assert.deepEqual(await inbox.check("owner-lead", undefined, "urgent", "invalid"),
    { recommendationCandidate: false });
  assert.deepEqual(await inbox.check("owner-lead", undefined, "urgent", event.eventId),
    { recommendationCandidate: true });
  assert.equal((await inbox.list())[0].pending, 4);
  await inbox.settleWake(event, "accepted");
  const picked = await inbox.check("owner-lead", undefined, "urgent");
  assert.deepEqual(picked.sample, [{
    id: "a", from: "", subject: subjects.a,
    recommendation: { topic: "네코챗", actionSignal: true },
  }]);
  assert.equal((await inbox.check("owner-lead", undefined, "urgent")).sample.length, 0);
  const manual = await inbox.check("owner-lead");
  assert.deepEqual(manual.sample.map((mail) => mail.id), ["b", "c", "d"]);
  assert.ok(manual.sample.every((mail) => !("recommendation" in mail)));
  assert.equal(JSON.stringify([...store.records]).includes("DO NOT EXPOSE"), false);
});

test("recommendation reference cases separate project relevance from urgency", async () => {
  const { matchGmailRecommendation } = await import("./gmail-inbox.mjs");
  const cases = [
    { subject: "ＮｅｋｏＣｈａｔ: application deadline", from: "official.invalid", expected: { topic: "NekoChat", actionSignal: true } },
    { subject: "NekoChat industry recap", from: "official.invalid", expected: { topic: "NekoChat", actionSignal: false } },
    { subject: "NekoChat newsletter: deadline", from: "official.invalid", expected: null },
    { subject: "Different company: application deadline", from: "official.invalid", expected: null },
  ];
  for (const { subject, from, expected } of cases)
    assert.deepEqual(matchGmailRecommendation({ subject, from }, {
      topics: ["NekoChat"], muted: ["newsletter"],
    }), expected, subject);
  assert.deepEqual(matchGmailRecommendation({
    subject: "결제 장애 확인 요청", from: "support.invalid",
  }, { topics: [], muted: [] }), { actionSignal: true });
  assert.equal(matchGmailRecommendation({
    subject: "이번 주 업데이트", from: "support.invalid",
  }, { topics: [], muted: [] }), null);
});

test("separates Gmail 404s, empty subjects, and readable titles instead of treating attempts as new mail", async () => {
  const inbox = createGmailInbox({
    store: recordsFor(),
    getAccessToken: async () => "fixture",
    request: async (url) => {
      if (url.pathname.endsWith("/profile")) return Response.json({ historyId: "100" });
      if (url.pathname.endsWith("/history")) return Response.json({
        historyId: "101",
        history: url.searchParams.get("startHistoryId") === "101" ? [] : [{
          messagesAdded: ["available", "blank", "unavailable"].map((id) => ({ message: { id } })),
        }],
      });
      if (url.pathname.endsWith("/messages")) return Response.json({ messages: [{ id: "available" }] });
      if (url.pathname.endsWith("/unavailable")) return new Response(null, { status: 404 });
      const subject = url.pathname.endsWith("/blank") ? "  " : "synthetic title";
      return Response.json({ payload: { headers: [{ name: "Subject", value: subject }] } });
    },
  });
  await inbox.change("lead", true);
  const check = await inbox.check("lead");
  assert.equal(check.checkedCount, 3);
  assert.deepEqual(check.counts, {
    attempted: 3, notFound: 1, returned: 2, withSubject: 1, withoutSubject: 1, filtered: 0, recovered: 0,
  });
  assert.deepEqual(check.sample.map(({ id }) => id), ["available", "blank"]);
  assert.equal((await inbox.check("lead")).counts.attempted, 0);
});

test("a queued 404 is recovered by its exact current inbox ID without opening unrelated mail", async () => {
  let directAttempts = 0;
  const paths = [];
  const inbox = createGmailInbox({
    store: recordsFor(),
    getAccessToken: async () => "fixture",
    request: async (url) => {
      const name = url.pathname.split("/").at(-1);
      paths.push(name);
      if (name === "profile") return Response.json({ historyId: "100" });
      if (name === "history") return Response.json({
        historyId: "101", history: [{
          messagesAdded: ["showing", "gone"].map((id) => ({ message: { id } })),
        }],
      });
      if (name === "messages") {
        assert.equal(url.searchParams.get("labelIds"), "INBOX");
        assert.equal(url.searchParams.get("fields"), "messages(id),nextPageToken");
        return Response.json({ messages: [{ id: "showing" }, { id: "unrelated" }] });
      }
      if (name === "gone" || (name === "showing" && ++directAttempts === 1))
        return new Response(null, { status: 404 });
      assert.equal(name, "showing");
      assert.equal(url.searchParams.get("format"), "metadata");
      return Response.json({ payload: { headers: [{ name: "Subject", value: "still visible" }] } });
    },
  });
  await inbox.change("lead", true);
  const result = await inbox.check("lead");
  assert.deepEqual(result.counts,
    { attempted: 2, returned: 1, notFound: 1, withSubject: 1, withoutSubject: 0, filtered: 0, recovered: 1 });
  assert.deepEqual(result.sample.map(({ id, subject }) => [id, subject]), [["showing", "still visible"]]);
  assert.equal(paths.includes("unrelated"), false);
  assert.equal(paths.filter((name) => name === "messages").length, 1);
});

test("current inbox title lookup is explicitly scoped, sees old visible mail, and does not advance arrival state", async () => {
  const store = recordsFor();
  const calls = [];
  const inbox = createGmailInbox({
    store,
    getAccessToken: async () => "fixture",
    request: async (url) => {
      const name = url.pathname.split("/").at(-1);
      calls.push(name);
      if (name === "profile") return Response.json({ historyId: "100" });
      if (name === "messages") {
        assert.equal(url.searchParams.get("maxResults"), "10");
        return Response.json({ messages: [{ id: "old-visible" }], nextPageToken: "next" });
      }
      assert.equal(name, "old-visible");
      assert.equal(url.searchParams.get("format"), "metadata");
      assert.equal(url.searchParams.get("fields"), "payload(headers)");
      return Response.json({ payload: { headers: [{ name: "Subject", value: "visible title" }] } });
    },
  });
  await inbox.change("lead", true);
  const baseline = JSON.stringify([...store.records]);
  await assert.rejects(
    inbox.check("not-authorized", undefined, undefined, undefined, "current-inbox"),
    { code: "GMAIL_AGENT_NOT_AUTHORIZED" }
  );
  const result = await inbox.check("lead", undefined, undefined, undefined, "current-inbox");
  assert.equal(result.source, "current-inbox");
  assert.equal(result.moreInInbox, true);
  assert.equal(result.counts.withSubject, 1);
  assert.equal(result.sample[0].subject, "visible title");
  assert.deepEqual(calls, ["profile", "messages", "old-visible"]);
  assert.equal(JSON.stringify([...store.records]), baseline);
});
