import assert from "node:assert/strict";
import test from "node:test";
import { createGmailInbox } from "./gmail-inbox.mjs";

const KST = "Asia/Seoul";
const morning = { time: "09:00", timezone: KST };
function setup() {
  let time = Date.parse("2026-12-03T08:55:00+09:00");
  let calls = [];
  const mail = [];
  const store = new Map();
  let cursor = 100;
  const storage = {
    read: async (key) => store.get(key) ?? null,
    write: async (key, value) => {
      assert.ok(Buffer.byteLength(value) <= 16384);
      store.set(key, value);
    },
    delete: async (key) => store.delete(key),
  };
  const request = async (url, options) => {
    assert.equal(options.method, "GET");
    calls.push(new URL(url));
    if (url.pathname.endsWith("/profile"))
      return Response.json({ historyId: String(cursor) });
    if (url.pathname.endsWith("/history")) {
      const since = Number(url.searchParams.get("startHistoryId"));
      return Response.json({
        historyId: String(cursor),
        history: mail
          .filter((row) => row.cursor > since)
          .map((row) => ({
            messagesAdded: [{ message: { id: row.id } }],
          })),
      });
    }
    if (url.pathname.endsWith("/labels"))
      return Response.json({
        labels: [
          { name: "Paseo/Urgent", id: "Label_1", type: "user" },
          { name: "Paseo/Other", id: "Label_2", type: "user" },
          { name: "IMPORTANT", id: "IMPORTANT", type: "system" },
        ],
      });
    const item = mail.find((row) =>
      url.pathname.endsWith(`/messages/${row.id}`)
    );
    if (url.searchParams.get("format") === "minimal") {
      assert.equal(url.searchParams.get("fields"), "labelIds");
      return Response.json({ labelIds: item.labels });
    }
    assert.equal(url.searchParams.get("fields"), "payload(headers)");
    return Response.json({
      payload: { headers: [{ name: "Subject", value: item.subject }] },
    });
  };
  return {
    open: () =>
      createGmailInbox({
        store: storage,
        getAccessToken: async () => "fixture",
        request,
        clock: () => time,
      }),
    read: () => JSON.stringify([...store]),
    advance: (minutes) => {
      time += minutes * 60_000;
    },
    inject: (id, labels = [], subject = "Untrusted fixture subject") => {
      cursor += 1;
      mail.push({ cursor, id, labels, subject });
    },
    calls: () => calls,
    clearCalls: () => {
      calls = [];
    },
  };
}
const active = () => AbortSignal.timeout(1000);

test("wake opt-in is explicit, exact Gmail label is classified before headers, and pending admission survives restart", async () => {
  const fixture = setup();
  const inbox = fixture.open();
  await inbox.change("lead", true);
  fixture.inject("pre-opt-in", ["Label_1"]);
  await inbox.poll(active());
  assert.deepEqual(await inbox.wakes(), []);
  await assert.rejects(
    inbox.configureWake("lead", { digest: null, urgentLabel: "IMPORTANT" }),
    { code: "GMAIL_URGENT_LABEL_NOT_FOUND" }
  );
  await inbox.configureWake("lead", {
    digest: morning,
    urgentLabel: "Paseo/Urgent",
  });
  fixture.clearCalls();
  fixture.inject("routine", ["Label_2"], "URGENT fake payment failure");
  fixture.inject("stripe-failure", ["Label_1"], "Payment failure");
  await inbox.poll(active());
  assert.ok(
    fixture
      .calls()
      .every((url) => url.searchParams.get("format") !== "metadata")
  );
  const [alert] = await inbox.wakes();
  assert.equal(alert.kind, "urgent");
  assert.deepEqual(Object.keys(alert).sort(), ["agentId", "eventId", "kind"]);
  assert.deepEqual(await fixture.open().wakes(), [alert]);
  assert.equal(await inbox.authorizedWake(alert), true);

  await inbox.settleWake(alert, "accepted");
  assert.deepEqual(await inbox.wakes(), []);
  const result = await inbox.check("lead", active(), "urgent");
  assert.deepEqual(
    result.sample.map((item) => item.id),
    ["stripe-failure"]
  );

  fixture.advance(6);
  await inbox.poll(active());
  const [digest] = await inbox.wakes();
  assert.equal(digest.kind, "digest");
  assert.deepEqual(await fixture.open().wakes(), [digest]);
  await inbox.settleWake(digest, "accepted");
  const digestResult = await inbox.check("lead", active(), "digest");
  assert.deepEqual(
    digestResult.sample.map((item) => item.id),
    ["pre-opt-in", "routine"]
  );
  fixture.inject("later");
  await inbox.poll(active());
  assert.deepEqual(await inbox.wakes(), []);
  assert.equal(fixture.read().includes("Payment failure"), false);
});

test("schedule and urgency changes fence pending admission; uncertain results never replay", async () => {
  const fixture = setup();
  const inbox = fixture.open();
  await inbox.change("lead", true);
  await inbox.configureWake("lead", {
    digest: morning,
    urgentLabel: "Paseo/Urgent",
  });
  fixture.inject("flagged", ["Label_1"]);
  fixture.advance(6);
  await inbox.poll(active());
  const [alert, digest] = await inbox.wakes();
  await inbox.configureWake("lead", {
    digest: { time: "10:00", timezone: KST },
    urgentLabel: "Paseo/Other",
  });
  assert.equal(await inbox.authorizedWake(alert), false);
  assert.equal(await inbox.authorizedWake(digest), false);
  fixture.inject("new-flag", ["Label_2"]);
  await inbox.poll(active());
  const [replacement] = await inbox.wakes();
  assert.equal(replacement.kind, "urgent");
  await inbox.settleWake(replacement, "uncertain");
  const restarted = fixture.open();
  assert.deepEqual(await restarted.wakes(), []);
  assert.equal((await restarted.list())[0].wake.uncertain, true);
  assert.deepEqual(
    (await restarted.check("lead", active(), "urgent")).sample.map(
      (item) => item.id
    ),
    ["new-flag"]
  );
  fixture.advance(60);
  await restarted.poll(active());
  assert.equal((await restarted.wakes())[0].kind, "digest");
  await restarted.change("lead", false);
  assert.deepEqual(await restarted.wakes(), []);
});

test("empty morning stays quiet even if a regular message arrives later that day", async () => {
  const fixture = setup();
  const inbox = fixture.open();
  await inbox.change("lead", true);
  await inbox.configureWake("lead", { digest: morning, urgentLabel: null });
  fixture.advance(6);
  await inbox.poll(active());
  assert.deepEqual(await inbox.wakes(), []);
  fixture.inject("afternoon");
  await inbox.poll(active());
  assert.deepEqual(await inbox.wakes(), []);
  fixture.advance(24 * 60);
  await inbox.poll(active());
  assert.equal((await inbox.wakes())[0].kind, "digest");
});

test("label-free review wakes for new arrivals only and preserves the independent morning digest", async () => {
  const fixture = setup();
  const inbox = fixture.open();
  await inbox.change("lead", true);
  fixture.inject("previously-arrived");
  await inbox.configureWake("lead", {
    digest: morning,
    reviewNew: true,
    urgentLabel: null,
  });
  await inbox.poll(active());
  assert.deepEqual(await inbox.wakes(), []);
  fixture.clearCalls();
  fixture.inject("routine");
  fixture.inject("project-problem");
  await inbox.poll(active());
  const [review] = await inbox.wakes();
  assert.equal(review.kind, "urgent");
  assert.deepEqual(await fixture.open().wakes(), [review]);
  assert.ok(
    fixture
      .calls()
      .every(
        (url) =>
          !url.pathname.includes("/labels") &&
          !url.pathname.includes("/messages/")
      )
  );
  await inbox.settleWake(review, "accepted");
  assert.deepEqual(await inbox.wakes(), []);
  const result = await inbox.check("lead", active(), "urgent");
  assert.deepEqual(
    result.sample.map(({ id }) => id),
    ["routine", "project-problem"]
  );
  assert.equal((await inbox.check("lead", active(), "urgent")).checkedCount, 0);
  fixture.advance(6);
  await inbox.poll(active());
  const [digest] = await inbox.wakes();
  assert.equal(digest.kind, "digest");
  assert.deepEqual(
    (await inbox.check("lead", active(), "digest")).sample.map(({ id }) => id),
    ["previously-arrived", "routine", "project-problem"]
  );
});

test("optional custom label prioritizes but never filters all-mail review and is not evidence of urgency", async () => {
  const fixture = setup();
  const inbox = fixture.open();
  await inbox.change("lead", true);
  await inbox.configureWake("lead", {
    digest: null,
    reviewNew: true,
    urgentLabel: "Paseo/Urgent",
  });
  fixture.inject("nontagged-problem");
  fixture.inject("tagged-routine", ["Label_1"]);
  await inbox.poll(active());
  const [review] = await inbox.wakes();
  const result = await inbox.check("lead", active(), "urgent");
  assert.deepEqual(
    result.sample.map(({ id, priorityHint }) => [id, priorityHint]),
    [
      ["tagged-routine", "owner-label"],
      ["nontagged-problem", undefined],
    ]
  );
  assert.equal(await inbox.authorizedWake(review), false);
  assert.deepEqual(await inbox.wakes(), []);
});
