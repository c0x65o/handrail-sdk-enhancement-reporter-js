import assert from "node:assert/strict";
import test from "node:test";

import {
  EnhancementReporterError,
  createEnhancementReporter,
  enhancementInformationRequest,
  enhancementReleaseSummary,
  normalizeEnhancementImages,
} from "../dist/index.js";

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

test("browser submissions are same-origin policy requests with uploaded and pasted images", async () => {
  const calls = [];
  const reporter = createEnhancementReporter({
    endpoint: "/api/handrail-enhancements",
    conversationId: "conversation-1",
    appVersion: "1.2.3",
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ request: { id: "enhancement-1", title: "Saved views", status: "received", terminal: false, linked_work_request: null }, replayed: false }), { status: 201 });
    },
  });
  assert.equal(reporter.appVersion, "1.2.3");
  const result = await reporter.submit({
    title: "Saved views",
    description: "Let me save these filters.",
    idempotencyKey: "intent-1",
    images: [
      { data: new Blob([png], { type: "image/png" }), filename: "upload.png", source: "upload" },
      { data: `data:image/png;base64,${Buffer.from(png).toString("base64")}`, filename: "paste.png", source: "clipboard" },
    ],
  });
  assert.equal(result.request.id, "enhancement-1");
  assert.equal(calls[0].url, "/api/handrail-enhancements");
  assert.equal(calls[0].init.credentials, "same-origin");
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.external_conversation_id, "conversation-1");
  assert.equal(payload.idempotency_key, "intent-1");
  assert.equal(payload.context.app_version, "1.2.3");
  assert.deepEqual(payload.attachments.map((item) => item.source), ["upload", "clipboard"]);
  assert.equal(payload.reporter_sdk.package, "@handrail/enhancement-reporter");
  assert.equal("automation_requests" in payload, false);
  assert.equal("token" in payload, false);
});

test("notification opt-in follows an accepted enhancement as a separate same-origin request", async () => {
  const calls = [];
  const reporter = createEnhancementReporter({
    endpoint: "/api/handrail-enhancements",
    fetch: async (url, init) => {
      calls.push({ url, init });
      return String(url).includes("/subscription")
        ? new Response(JSON.stringify({
            notification_subscription: {
              active: true,
              created: true,
              recipient_hint: "r***@example.com",
              subscribed_at: "2026-08-25T12:00:00.000Z",
            },
          }), { status: 201 })
        : new Response(JSON.stringify({
            request: {
              id: "enhancement-notify-1",
              title: "Saved views",
              status: "needs_attention",
              terminal: false,
            },
            replayed: false,
          }), { status: 201 });
    },
  });
  const result = await reporter.submit({
    title: "Saved views",
    description: "Let me save these filters.",
    notification: {
      notifyOnResolution: true,
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "/api/handrail-enhancements");
  assert.equal(
    calls[1].url,
    "/api/handrail-enhancements/requests/enhancement-notify-1/subscription",
  );
  assert.equal(JSON.parse(calls[0].init.body).reporter_notification, undefined);
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    reporter_notification: {
      notify_on_resolution: true,
      consent_version: "v1",
    },
  });
  assert.equal(result.notification_subscription.active, true);
  assert.equal(result.notification_warning, null);
});

test("notification failure does not turn an accepted enhancement into a failure", async () => {
  const reporter = createEnhancementReporter({
    fetch: async (url) => String(url).includes("/subscription")
      ? new Response("unavailable", { status: 503 })
      : new Response(JSON.stringify({
          request: {
            id: "enhancement-notify-2",
            title: "Saved views",
            status: "needs_attention",
            terminal: false,
          },
          replayed: false,
        }), { status: 201 }),
  });
  const result = await reporter.submit({
    title: "Saved views",
    description: "Let me save these filters.",
    notification: {
      notifyOnResolution: true,
    },
  });
  assert.equal(result.request.id, "enhancement-notify-2");
  assert.equal(result.notification_subscription, null);
  assert.match(result.notification_warning, /enhancement was sent/u);
});

test("image normalization validates types, signatures, and count", async () => {
  const normalized = await normalizeEnhancementImages([{ data: png.buffer, mimeType: "image/png", source: "clipboard" }]);
  assert.equal(normalized[0].size_bytes, png.byteLength);
  assert.equal(normalized[0].source, "clipboard");
  await assert.rejects(normalizeEnhancementImages([{ data: new Uint8Array([1, 2, 3]).buffer, mimeType: "image/png" }]), EnhancementReporterError);
  await assert.rejects(normalizeEnhancementImages(Array.from({ length: 9 }, () => ({ data: png.buffer, mimeType: "image/png" }))), { code: "image_count_exceeded" });
});

test("absolute and cross-origin browser endpoints are rejected", () => {
  assert.throws(() => createEnhancementReporter({ endpoint: "https://handrail.example/api" }), { code: "invalid_configuration" });
  assert.throws(() => createEnhancementReporter({ endpoint: "//handrail.example/api" }), { code: "invalid_configuration" });
});

test("history release summaries prefer production and report the change version", () => {
  const production = enhancementReleaseSummary({
    release_tracking: {
      auto_commit: { commits: [{ version: "1.4.0", commit_sha: "abc" }] },
      environments: [
        { environment: "staging", deployment_state: "fully_deployed", targets: [{ contains_change: true, current_version: "1.4.0" }] },
        { environment: "production", deployment_state: "fully_deployed", deployed_at: "2026-08-20T18:42:00.000Z", targets: [{ contains_change: true, current_version: "1.4.0" }] },
      ],
    },
  });
  assert.deepEqual(production, {
    state: "deployed",
    label: "Deployed · v1.4.0",
    environment: "production",
    version: "v1.4.0",
    deployedAt: "2026-08-20T18:42:00.000Z",
  });
  assert.equal(enhancementReleaseSummary({
    release_tracking: { auto_commit: { commits: [{ version: "1.5.0" }] }, environments: [] },
  }).label, "Deployment status unavailable · v1.5.0");
  assert.deepEqual(enhancementReleaseSummary({
    release_tracking: {
      auto_commit: { commits: [{ version: "1.5.0" }] },
      environments: [{ environment: "production", deployment_state: "unknown", targets: [] }],
    },
  }), {
    state: "unknown",
    label: "Deployment status unavailable · v1.5.0",
    environment: null,
    version: "v1.5.0",
    deployedAt: null,
  });
  assert.equal(enhancementReleaseSummary({ release_tracking: null }).label, "Deployment status unavailable");
});

test("browser dismissal stays on the same-origin reporter endpoint", async () => {
  const calls = [];
  const reporter = createEnhancementReporter({
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        contract_version: "v1",
        request_id: "request-1",
        dismissed: true,
        dismissed_at: "2026-08-13T20:00:00.000Z",
        underlying_request_preserved: true,
      }));
    },
  });
  assert.equal((await reporter.dismiss("request-1")).underlying_request_preserved, true);
  assert.equal(calls[0].url, "/api/handrail-enhancements/requests/request-1/dismiss");
  assert.equal(calls[0].init.method, "POST");
});

test("headless history exposes UI counts, filters, restore, and bulk succeeded dismissal", async () => {
  const calls = [];
  const reporter = createEnhancementReporter({
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (String(url).includes("dismiss-succeeded")) {
        return new Response(JSON.stringify({
          contract_version: "v1",
          dismissed_count: 2,
          underlying_requests_preserved: true,
        }));
      }
      if (init?.method === "DELETE") {
        return new Response(JSON.stringify({
          contract_version: "v1",
          request_id: "request-1",
          dismissed: false,
          dismissed_at: null,
          underlying_request_preserved: true,
        }));
      }
      return new Response(JSON.stringify({
        contract_version: "v1",
        requests: [],
        summary: {
          total: 7,
          needs_attention: 1,
          in_progress: 2,
          succeeded: 3,
          closed: 1,
        },
        query: {
          search: "calendar",
          statusGroup: "succeeded",
          sort: "oldest",
          visibility: "dismissed",
        },
        pagination: { limit: 9, offset: 0, total: 3, has_more: false },
      }));
    },
  });

  const page = await reporter.list({
    limit: 9,
    search: "calendar",
    statusGroup: "succeeded",
    sort: "oldest",
    visibility: "dismissed",
  });
  assert.equal(page.summary.total, 7);
  assert.equal(page.summary.succeeded, 3);
  assert.match(calls[0].url, /search=calendar/u);
  assert.match(calls[0].url, /status_group=succeeded/u);
  assert.match(calls[0].url, /sort=oldest/u);
  assert.match(calls[0].url, /visibility=dismissed/u);

  assert.equal((await reporter.restore("request-1")).dismissed, false);
  assert.equal(calls[1].init.method, "DELETE");
  assert.equal((await reporter.dismissSucceeded()).dismissed_count, 2);
  assert.equal(calls[2].url, "/api/handrail-enhancements/requests/dismiss-succeeded");
  assert.equal(calls[2].init.method, "POST");
});

test('All users history discovers fresh verified policy and aborts stale responses', async () => {
  let allowed = false, authenticated = true, requests = 0, release;
  const reporter = createEnhancementReporter({ fetch: async (url) => {
    if (String(url).endsWith('/policy')) return new Response(JSON.stringify({ contract_version: 'v1', principal: { authenticated, authentication_method: 'known_users_direct_session' }, enhancement_reporting: { history: { enabled: true, all_users: allowed } } }));
    requests++;
    assert.match(String(url), /audience=all/);
    if (release === 'wait') await new Promise(resolve => { release = resolve; });
    return new Response(JSON.stringify({ contract_version: 'v1', requests: [], pagination: { limit: 20, total: 0, offset: 0, has_more: false } }));
  } });
  await assert.rejects(reporter.list({ audience: 'all' })); assert.equal(requests, 0);
  allowed = true; await reporter.list({ audience: 'all' }); assert.equal(requests, 1);
  authenticated = false; await assert.rejects(reporter.list({ audience: 'all' })); assert.equal(requests, 1);
  authenticated = true; allowed = false; await assert.rejects(reporter.lookup('other', { audience: 'all' }));
  allowed = true; release = 'wait'; const controller = new AbortController();
  const pending = reporter.list({ audience: 'all', signal: controller.signal });
  while (typeof release !== 'function') await new Promise(resolve => setTimeout(resolve, 1));
  controller.abort(); release(); await assert.rejects(pending, /cancelled/);
});

const informationRequest = {
  id: "ir-1",
  current_behavior: "Exports include every column.",
  question: "Which columns should the export include?",
  options: ["Only visible columns", "Every column"],
  allows_written_answer: true,
  asked_at: "2026-11-18T12:00:00.000Z",
  response_allowed: true,
  grants_implementation_authority: false,
};

test("answering an information request posts exactly the contract body to the same-origin route", async () => {
  const calls = [];
  const reporter = createEnhancementReporter({
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({
        contract_version: "v1", answered: true, replayed: false, information_request_id: "ir-1",
        assessment_id: "assessment-2", assessment_status: "queued", warning: null,
        implementation_authority: false, deployment_authority: false,
      }));
    },
  });
  const result = await reporter.answerInformationRequest("enh 1", {
    informationRequestId: "ir-1",
    option: "Only visible columns",
    answer: "  Keep the sort order too.  ",
  });
  assert.equal(result.answered, true);
  assert.equal(calls[0].url, "/api/handrail-enhancements/requests/enh%201/clarifications");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    information_request_id: "ir-1",
    option: "Only visible columns",
    answer: "Keep the sort order too.",
  });

  await reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1", answer: "Just the totals." });
  assert.deepEqual(JSON.parse(calls[1].init.body), { information_request_id: "ir-1", answer: "Just the totals." });
  await reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1", option: "Every column", answer: "   " });
  assert.deepEqual(JSON.parse(calls[2].init.body), { information_request_id: "ir-1", option: "Every column" });

  await assert.rejects(reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1" }), { code: "information_request_answer_invalid" });
  await assert.rejects(reporter.answerInformationRequest("enh-1", { informationRequestId: "", answer: "x" }), { code: "information_request_answer_invalid" });
  await assert.rejects(reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1", answer: "x".repeat(4_001) }), { code: "information_request_answer_invalid" });
  assert.equal(calls.length, 3, "invalid answers never reach the network");
});

test("answering surfaces server errors and honors abort signals", async () => {
  let respond = async () => new Response(JSON.stringify({ error: "This question was already answered.", code: "information_request_already_answered" }), { status: 409 });
  const reporter = createEnhancementReporter({ fetch: (...args) => respond(...args) });
  await assert.rejects(
    reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1", answer: "Yes" }),
    (error) => error instanceof EnhancementReporterError
      && error.code === "information_request_already_answered"
      && error.statusCode === 409
      && error.message === "This question was already answered.",
  );
  let seenSignal;
  respond = async (_url, init) => { seenSignal = init.signal; return new Response(JSON.stringify({ contract_version: "v1", answered: true })); };
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(reporter.answerInformationRequest("enh-1", { informationRequestId: "ir-1", answer: "Yes", signal: controller.signal }), /cancelled/);
  assert.equal(seenSignal, controller.signal);
});

test("history records tolerate missing and malformed information requests without rejecting the page", async () => {
  const base = { title: "Export", status: "needs_clarification", status_group: "needs_attention", terminal: false, dismissed: false, dismissed_at: null };
  const rows = [
    { ...base, id: "valid", information_request: informationRequest },
    { ...base, id: "missing" },
    { ...base, id: "one-option", information_request: { ...informationRequest, options: ["Only one"] } },
    { ...base, id: "five-options", information_request: { ...informationRequest, options: ["a", "b", "c", "d", "e"] } },
    { ...base, id: "bad-options", information_request: { ...informationRequest, options: "Only visible columns" } },
    { ...base, id: "non-string-option", information_request: { ...informationRequest, options: ["a", 2] } },
    { ...base, id: "no-question", information_request: { ...informationRequest, question: "  " } },
    { ...base, id: "string", information_request: "Which columns?" },
    { ...base, id: "wrong-status", status: "assessing", status_group: "in_progress", information_request: informationRequest },
    { ...base, id: "shared", is_owner: false, information_request: informationRequest },
    { ...base, id: "write-in-only", information_request: { ...informationRequest, options: [], current_behavior: 7, response_allowed: "yes" } },
  ];
  const reporter = createEnhancementReporter({
    fetch: async (url) => new Response(JSON.stringify(String(url).includes("/requests/")
      ? { ...base, id: "valid", information_request: { ...informationRequest, extra: "ignored" } }
      : { contract_version: "v1", requests: rows, summary: null, query: null, pagination: { limit: 20, offset: 0, total: rows.length, has_more: false } })),
  });
  const page = await reporter.list();
  assert.equal(page.requests.length, rows.length);
  const byId = Object.fromEntries(page.requests.map((row) => [row.id, row.information_request]));
  assert.deepEqual(byId.valid, informationRequest);
  assert.deepEqual(byId.shared, informationRequest);
  for (const id of ["missing", "one-option", "five-options", "bad-options", "non-string-option", "no-question", "string", "wrong-status"]) {
    assert.equal(byId[id], null, id);
  }
  assert.deepEqual(byId["write-in-only"], { ...informationRequest, options: [], current_behavior: null, response_allowed: false });
  const lookedUp = await reporter.lookup("valid");
  assert.deepEqual(lookedUp.information_request, informationRequest);
  assert.equal(enhancementInformationRequest({ status: "needs_clarification" }), null);
  assert.equal(enhancementInformationRequest(null), null);
});

test("eight files including a ZIP are encoded without image conversion", async () => {
  const data = new Uint8Array(22);
  data.set([80, 75, 5, 6]);
  const zip = { filename: "logs.zip", data, mimeType: "application/zip" };
  const files = await normalizeEnhancementImages([...Array(7).fill({ data: png, mimeType: "image/png" }), zip]);
  assert.equal(files.length, 8);
  assert.equal(files[7].data_url, "data:application/zip;base64," + Buffer.from(data).toString("base64"));
  await assert.rejects(normalizeEnhancementImages([{ ...zip, data: png }]), { code: "invalid_image" });
});
