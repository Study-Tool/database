import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";

const execFileAsync = promisify(execFile);
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const relayDir = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(relayDir, "worker.js");
const migrationPath = path.join(relayDir, "..", "migrations", "0005_consolidate_runtime_tables.sql");

const workerSource = fs.readFileSync(workerPath, "utf8");
const migrationSql = fs.readFileSync(migrationPath, "utf8");

// 1. Static migration & worker hardening invariants
assert.doesNotMatch(workerSource, /CREATE TABLE IF NOT EXISTS/, "worker.js must not execute hot-path CREATE TABLE DDL");
assert.doesNotMatch(workerSource, /CREATE INDEX IF NOT EXISTS/, "worker.js must not execute hot-path CREATE INDEX DDL");
assert.doesNotMatch(workerSource, /err\.message/, "worker.js must not leak err.message in responses");

for (const table of [
  "telemetry_events",
  "idx_telemetry_events_created_at",
  "feature_flags",
  "remote_config_overrides",
  "course_reviewability_reports",
  "study_guide_refresh_requests",
  "community_submission_dedupe",
  "reported_unknown_signatures",
  "reported_quiz_anomalies",
  "triage_cursors",
]) {
  assert.ok(migrationSql.includes(table), `0005 migration must define ${table}`);
}

function createWorkerInstance(initialNow = 1_800_000_000_000) {
  let fakeNow = initialNow;
  class MockDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() {
      return fakeNow;
    }
  }
  const context = vm.createContext({
    Response,
    Request,
    URL,
    TextEncoder,
    TextDecoder,
    Date: MockDate,
    crypto: webcrypto,
    btoa,
    atob,
    fetch: async () => {
      throw new Error("Unexpected network call");
    },
  });
  vm.runInContext(
    workerSource.replace("export default {", "globalThis.worker = {"),
    context,
    { filename: "worker.js" }
  );
  return {
    worker: context.worker,
    setNow(ts) {
      fakeNow = ts;
    },
    getNow() {
      return fakeNow;
    },
  };
}

function createStatefulMockDb() {
  const state = {
    communitySubmissions: [],
    bugReports: [],
    anomalyReports: [],
    unknownSignatures: [],
    studyGuideRefreshRequests: [],
    telemetryEvents: [],
    courseReviewabilityReports: [],
    accountTransfers: [{ lookup_hash: "keep-forever", iv: "iv", ciphertext: "cipher" }],
    contributorKeys: [],
    triageCursors: new Map(),
    throwOnInsertBugReport: false,
  };

  const db = {
    state,
    prepare(sql) {
      const norm = String(sql || "").replace(/\s+/g, " ").trim();
      function makeRunner(params = []) {
        return {
          async run() {
            if (norm.startsWith("INSERT OR REPLACE INTO reported_unknown_signatures")) {
              const [signature, subjectCode, reportedAt] = params;
              const idx = state.unknownSignatures.findIndex((r) => r.signature === signature);
              const row = { signature, subject_code: subjectCode, reported_at: reportedAt };
              if (idx >= 0) state.unknownSignatures[idx] = row;
              else state.unknownSignatures.push(row);
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO bug_reports")) {
              if (state.throwOnInsertBugReport) {
                throw new Error("SECRET_INTERNAL_SQL_STACK_TRACE");
              }
              const [title, payloadJson, createdAt] = params;
              const id = state.bugReports.length
                ? Math.max(...state.bugReports.map((r) => r.id)) + 1
                : 1;
              state.bugReports.push({ id, title, payload_json: payloadJson, created_at: createdAt });
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO triage_cursors")) {
              const [kind, cursorText, cursorInt, updatedAt] = params;
              const prev = state.triageCursors.get(kind) || {
                kind,
                cursor_text: null,
                cursor_int: null,
                updated_at: updatedAt,
              };
              state.triageCursors.set(kind, {
                kind,
                cursor_text: cursorText !== null ? cursorText : prev.cursor_text,
                cursor_int: cursorInt !== null ? cursorInt : prev.cursor_int,
                updated_at: updatedAt,
              });
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("DELETE FROM telemetry_events WHERE created_at < ?")) {
              const [cutoffIso] = params;
              const before = state.telemetryEvents.length;
              state.telemetryEvents = state.telemetryEvents.filter((r) => r.created_at >= cutoffIso);
              return { meta: { changes: before - state.telemetryEvents.length } };
            }
            if (norm.startsWith("DELETE FROM reported_unknown_signatures WHERE reported_at < ?")) {
              const [cutoffIso] = params;
              const before = state.unknownSignatures.length;
              state.unknownSignatures = state.unknownSignatures.filter((r) => r.reported_at >= cutoffIso);
              return { meta: { changes: before - state.unknownSignatures.length } };
            }
            if (norm.startsWith("DELETE FROM bug_reports WHERE created_at < ?")) {
              const [cutoffMs] = params;
              const before = state.bugReports.length;
              state.bugReports = state.bugReports.filter((r) => r.created_at >= cutoffMs);
              return { meta: { changes: before - state.bugReports.length } };
            }
            if (norm.startsWith("DELETE FROM anomaly_reports WHERE created_at < ?")) {
              const [cutoffMs] = params;
              const before = state.anomalyReports.length;
              state.anomalyReports = state.anomalyReports.filter((r) => r.created_at >= cutoffMs);
              return { meta: { changes: before - state.anomalyReports.length } };
            }
            if (norm.startsWith("DELETE FROM course_reviewability_reports WHERE reported_at < ?")) {
              const [cutoffMs] = params;
              const before = state.courseReviewabilityReports.length;
              state.courseReviewabilityReports = state.courseReviewabilityReports.filter((r) => r.reported_at >= cutoffMs);
              return { meta: { changes: before - state.courseReviewabilityReports.length } };
            }
            if (norm.startsWith("DELETE FROM study_guide_refresh_requests WHERE requested_at < ?")) {
              const [cutoffMs] = params;
              const before = state.studyGuideRefreshRequests.length;
              state.studyGuideRefreshRequests = state.studyGuideRefreshRequests.filter((r) => r.requested_at >= cutoffMs);
              return { meta: { changes: before - state.studyGuideRefreshRequests.length } };
            }
            if (norm.startsWith("DELETE FROM contributor_gemini_keys WHERE last_activity_at < ?")) {
              const [cutoffIso] = params;
              const before = state.contributorKeys.length;
              state.contributorKeys = state.contributorKeys.filter((r) => r.last_activity_at >= cutoffIso);
              return { meta: { changes: before - state.contributorKeys.length } };
            }
            if (norm.startsWith("UPDATE contributor_gemini_keys SET in_flight_count = 0")) {
              const [nowIso, staleIso] = params;
              let changes = 0;
              for (const k of state.contributorKeys) {
                if (k.in_flight_count > 0 && k.updated_at < staleIso) {
                  k.in_flight_count = 0;
                  k.updated_at = nowIso;
                  changes += 1;
                }
              }
              return { meta: { changes } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (norm.startsWith("SELECT signature FROM reported_unknown_signatures WHERE signature = ?")) {
              const [sig] = params;
              return state.unknownSignatures.find((r) => r.signature === sig) || null;
            }
            if (norm.startsWith("SELECT COUNT(*) AS report_count")) {
              return { report_count: 0, last_reported_at: null };
            }
            return null;
          },
          async all() {
            if (norm.startsWith("SELECT kind, cursor_text, cursor_int FROM triage_cursors")) {
              return { results: Array.from(state.triageCursors.values()) };
            }
            if (norm.startsWith("SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions")) {
              const afterId = norm.includes("id > ?") ? Number(params[0] || 0) : 0;
              const pendingOnly = norm.includes("status = 'pending'");
              const filtered = state.communitySubmissions
                .filter((r) => (!pendingOnly || r.status === "pending") && r.id > afterId)
                .sort((a, b) => a.id - b.id)
                .slice(0, 2001);
              return { results: filtered };
            }
            if (norm.startsWith("SELECT id, title, payload_json, created_at FROM bug_reports WHERE id > ?")) {
              const [afterId, limit] = params;
              return {
                results: state.bugReports
                  .filter((r) => r.id > afterId)
                  .sort((a, b) => a.id - b.id)
                  .slice(0, limit),
              };
            }
            if (norm.startsWith("SELECT id, dedupe_key, anomaly_type, subject_code, payload_json, created_at FROM anomaly_reports WHERE id > ?")) {
              const [afterId, limit] = params;
              return {
                results: state.anomalyReports
                  .filter((r) => r.id > afterId)
                  .sort((a, b) => a.id - b.id)
                  .slice(0, limit),
              };
            }
            if (norm.startsWith("SELECT signature, subject_code, reported_at FROM reported_unknown_signatures")) {
              const [afterAt, limit] = params;
              return {
                results: state.unknownSignatures
                  .filter((r) => String(r.reported_at || "") > afterAt)
                  .sort((a, b) => String(a.reported_at).localeCompare(String(b.reported_at)))
                  .slice(0, limit),
              };
            }
            if (norm.startsWith("SELECT subject_code, requested_at, issue_number FROM study_guide_refresh_requests")) {
              const [afterAt, limit] = params;
              return {
                results: state.studyGuideRefreshRequests
                  .filter((r) => r.requested_at > afterAt)
                  .sort((a, b) => a.requested_at - b.requested_at)
                  .slice(0, limit),
              };
            }
            return { results: [] };
          },
        };
      }
      return {
        ...makeRunner([]),
        bind(...params) {
          return makeRunner(params);
        },
      };
    },
  };
  return db;
}

// 2. Version default = 0.1.10 and public vs admin CORS separation
{
  const { worker } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db, EXPORT_SECRET: "exp-secret", ADMIN_KEY: "adm-secret" };

  const verRes = await worker.fetch(new Request("https://relay.example/version"), env);
  assert.equal(verRes.status, 200);
  assert.equal(verRes.headers.get("Access-Control-Allow-Origin"), "*");
  const verJson = await verRes.json();
  assert.equal(verJson.latestVersion, "0.1.10");

  // Public 400 error on POST / must still include corsHeaders
  const badSubRes = await worker.fetch(
    new Request("https://relay.example/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "!!invalid!!" }),
    }),
    env
  );
  assert.equal(badSubRes.status, 400);
  assert.equal(badSubRes.headers.get("Access-Control-Allow-Origin"), "*");

  // Privileged routes and OPTIONS must NOT include wildcard CORS
  for (const [method, url] of [
    ["OPTIONS", "https://relay.example/v1/export"],
    ["GET", "https://relay.example/v1/export"],
    ["OPTIONS", "https://relay.example/v1/triage/export"],
    ["GET", "https://relay.example/v1/triage/export"],
    ["POST", "https://relay.example/v1/triage/ack"],
    ["POST", "https://relay.example/admin/flags"],
    ["OPTIONS", "https://relay.example/admin/config"],
  ]) {
    const res = await worker.fetch(new Request(url, { method }), env);
    assert.equal(
      res.headers.get("Access-Control-Allow-Origin"),
      null,
      `${method} ${url} must not return Access-Control-Allow-Origin: *`
    );
  }
}

// 3. Unknown question persistence + dedupe + bounded cache (>500)
{
  const { worker, setNow } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db };

  const first = await worker.fetch(
    new Request("https://relay.example/unknown-question", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signature: "sig-dragdrop-1", subjectCode: "cs6204" }),
    }),
    env
  );
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.success, true);
  assert.equal(firstJson.stored, "d1");
  assert.equal(firstJson.duplicate, false);
  assert.equal(db.state.unknownSignatures.length, 1);
  assert.equal(db.state.unknownSignatures[0].subject_code, "CS6204");

  const dup = await worker.fetch(
    new Request("https://relay.example/unknown-question", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signature: "sig-dragdrop-1", subjectCode: "cs6204" }),
    }),
    env
  );
  assert.equal(dup.status, 200);
  assert.equal((await dup.json()).duplicate, true);

  // Verify bounding above 500 signatures doesn't error and allows old signatures to evict cleanly
  for (let i = 0; i < 510; i += 1) {
    setNow(1_800_000_000_000 + i * 1000);
    const r = await worker.fetch(
      new Request("https://relay.example/unknown-question", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": `198.51.100.${(i % 250) + 1}`,
        },
        body: JSON.stringify({ signature: `sig-bound-${i}`, subjectCode: "IT6200" }),
      }),
      env
    );
    assert.equal(r.status, 200);
  }
  assert.equal(db.state.unknownSignatures.length, 511);
}

// 4. Bug report preserves questionsSummary and settings, and hides internal 500 stack traces
{
  const { worker } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db };

  const bugRes = await worker.fetch(
    new Request("https://relay.example/report-bug", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subjectCode: "CS6204",
        contributorId: "contrib-1",
        clientVersion: "0.1.10",
        description: "Auto-pick skipped dropdown question #3",
        questionsSummary: [{ num: 3, type: "gapselect", answered: false, grade: "0/1" }],
        settings: { autoQuizMode: true, aiQuizEnabled: false },
        logs: ["step 1"],
        breadcrumbs: ["opened quiz"],
      }),
    }),
    env
  );
  assert.equal(bugRes.status, 200);
  assert.equal(db.state.bugReports.length, 1);
  const storedPayload = JSON.parse(db.state.bugReports[0].payload_json);
  assert.deepEqual(storedPayload.questionsSummary, [{ num: 3, type: "gapselect", answered: false, grade: "0/1" }]);
  assert.deepEqual(storedPayload.settings, { autoQuizMode: true, aiQuizEnabled: false });

  // Force DB failure and assert 500 hides internal error message
  db.state.throwOnInsertBugReport = true;
  const errRes = await worker.fetch(
    new Request("https://relay.example/report-bug", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subjectCode: "CS6204",
        contributorId: "contrib-2",
        description: "Another valid bug report description",
      }),
    }),
    env
  );
  assert.equal(errRes.status, 500);
  const errText = await errRes.text();
  assert.ok(!errText.includes("SECRET_INTERNAL_SQL_STACK_TRACE"), "500 response must not leak err.message");
}

// 5. GET /v1/export?afterId=<int> pagination + constant-time auth
{
  const { worker } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db, EXPORT_SECRET: "export-secret-xyz" };

  for (let i = 1; i <= 2005; i += 1) {
    db.state.communitySubmissions.push({
      id: i,
      subject_code: "CS6204",
      source: "review_screen",
      evidence_type: "moodle_review",
      status: "pending",
      created_at: 1_800_000_000_000 + i,
      payload_json: JSON.stringify({ questions: [{ question: `Q${i}`, answer: `A${i}`, verified: true }] }),
    });
  }

  const badAuth = await worker.fetch(
    new Request("https://relay.example/v1/export", {
      headers: { Authorization: "Bearer export-secret-xy" },
    }),
    env
  );
  assert.equal(badAuth.status, 401);

  const page1Res = await worker.fetch(
    new Request("https://relay.example/v1/export?afterId=0", {
      headers: { Authorization: "Bearer export-secret-xyz" },
    }),
    env
  );
  assert.equal(page1Res.status, 200);
  const page1 = await page1Res.json();
  assert.equal(page1.submissionCount, 2000);
  assert.equal(page1.maxId, 2000);
  assert.equal(page1.hasMore, true);

  const page2Res = await worker.fetch(
    new Request(`https://relay.example/v1/export?afterId=${page1.maxId}`, {
      headers: { Authorization: "Bearer export-secret-xyz" },
    }),
    env
  );
  assert.equal(page2Res.status, 200);
  const page2 = await page2Res.json();
  assert.equal(page2.submissionCount, 5);
  assert.equal(page2.maxId, 2005);
  assert.equal(page2.hasMore, false);
}

// 6. GET /v1/triage/export and POST /v1/triage/ack cursor workflow
{
  const { worker } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db, EXPORT_SECRET: "triage-secret-123" };

  db.state.bugReports.push({
    id: 4,
    title: "Bug 4",
    payload_json: JSON.stringify({ description: "Sample bug 4" }),
    created_at: 1_800_000_001_000,
  });
  db.state.anomalyReports.push({
    id: 7,
    dedupe_key: "CS6204:VERIFIED_ANSWER_FAILED:Q",
    anomaly_type: "VERIFIED_ANSWER_FAILED",
    subject_code: "CS6204",
    payload_json: JSON.stringify({ questionRaw: "Q" }),
    created_at: 1_800_000_002_000,
  });
  db.state.unknownSignatures.push({
    signature: "sig-new-1",
    subject_code: "IT6200",
    reported_at: "2026-12-01T10:00:00.000Z",
  });
  db.state.studyGuideRefreshRequests.push({
    installation_hash: "sensitive-hash-must-not-leak",
    subject_code: "CS6201",
    requested_at: 1_800_000_003_000,
    issue_number: null,
  });

  const unauthTriage = await worker.fetch(new Request("https://relay.example/v1/triage/export"), env);
  assert.equal(unauthTriage.status, 401);

  const exportRes = await worker.fetch(
    new Request("https://relay.example/v1/triage/export", {
      headers: { "X-AMAES-Export-Secret": "triage-secret-123" },
    }),
    env
  );
  assert.equal(exportRes.status, 200);
  const triage = await exportRes.json();
  assert.equal(triage.bugReports.length, 1);
  assert.equal(triage.anomalyReports.length, 1);
  assert.equal(triage.unknownSignatures.length, 1);
  assert.equal(triage.studyGuideRefreshRequests.length, 1);
  assert.equal("installation_hash" in triage.studyGuideRefreshRequests[0], false);
  assert.deepEqual(triage.cursors, {
    maxBugId: 4,
    maxAnomalyId: 7,
    latestUnknownAt: "2026-12-01T10:00:00.000Z",
    latestRefreshAt: 1_800_000_003_000,
  });

  const ackRes = await worker.fetch(
    new Request("https://relay.example/v1/triage/ack", {
      method: "POST",
      headers: {
        Authorization: "Bearer triage-secret-123",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(triage.cursors),
    }),
    env
  );
  assert.equal(ackRes.status, 200);

  const emptyAfterAck = await (
    await worker.fetch(
      new Request("https://relay.example/v1/triage/export", {
        headers: { Authorization: "Bearer triage-secret-123" },
      }),
      env
    )
  ).json();
  assert.equal(emptyAfterAck.bugReports.length, 0);
  assert.equal(emptyAfterAck.anomalyReports.length, 0);
  assert.equal(emptyAfterAck.unknownSignatures.length, 0);
  assert.equal(emptyAfterAck.studyGuideRefreshRequests.length, 0);
}

// 7. readBoundedJson 413 checks & sliding-window rate limit 429 check
{
  const { worker } = createWorkerInstance();
  const db = createStatefulMockDb();
  const env = { DB: db, EXPORT_SECRET: "s", ADMIN_KEY: "a" };

  const bigPost = await worker.fetch(
    new Request("https://relay.example/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "CS6204", pad: "x".repeat(520 * 1024) }),
    }),
    env
  );
  assert.equal(bigPost.status, 413);

  const bigAdmin = await worker.fetch(
    new Request("https://relay.example/admin/flags", {
      method: "POST",
      headers: { Authorization: "Bearer a", "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70 * 1024) }),
    }),
    env
  );
  assert.equal(bigAdmin.status, 413);

  const bigAck = await worker.fetch(
    new Request("https://relay.example/v1/export/ack", {
      method: "POST",
      headers: { Authorization: "Bearer s", "Content-Type": "application/json" },
      body: JSON.stringify({ maxId: 1, pad: "x".repeat(5 * 1024) }),
    }),
    env
  );
  assert.equal(bigAck.status, 413);

  // Trigger 60 allowed requests and expect 61st to return 429 with Retry-After
  for (let i = 0; i < 60; i += 1) {
    const okRes = await worker.fetch(
      new Request("https://relay.example/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.55" },
        body: JSON.stringify({ anon_id: "user-1", event: "heartbeat" }),
      }),
      env
    );
    assert.equal(okRes.status, 200);
  }
  const limitedRes = await worker.fetch(
    new Request("https://relay.example/telemetry", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.55" },
      body: JSON.stringify({ anon_id: "user-1", event: "heartbeat" }),
    }),
    env
  );
  assert.equal(limitedRes.status, 429);
  assert.ok(Number(limitedRes.headers.get("Retry-After")) >= 1);
}

// 8. scheduled() 90-day TTL cleanup (ISO vs epoch ms) & stuck in_flight_count reset (>5m)
{
  const now = Date.UTC(2026, 11, 17, 3, 47, 0);
  const { worker } = createWorkerInstance(now);
  const db = createStatefulMockDb();
  const env = { DB: db };

  const ms91DaysAgo = now - 91 * 24 * 60 * 60 * 1000;
  const ms10DaysAgo = now - 10 * 24 * 60 * 60 * 1000;
  const iso91DaysAgo = new Date(ms91DaysAgo).toISOString();
  const iso10DaysAgo = new Date(ms10DaysAgo).toISOString();
  const iso6MinAgo = new Date(now - 6 * 60 * 1000).toISOString();
  const iso1MinAgo = new Date(now - 60 * 1000).toISOString();

  db.state.telemetryEvents.push(
    { id: 1, created_at: iso91DaysAgo },
    { id: 2, created_at: iso10DaysAgo }
  );
  db.state.unknownSignatures.push(
    { signature: "old-sig", reported_at: iso91DaysAgo },
    { signature: "new-sig", reported_at: iso10DaysAgo }
  );
  db.state.bugReports.push(
    { id: 1, created_at: ms91DaysAgo },
    { id: 2, created_at: ms10DaysAgo }
  );
  db.state.anomalyReports.push(
    { id: 1, created_at: ms91DaysAgo },
    { id: 2, created_at: ms10DaysAgo }
  );
  db.state.courseReviewabilityReports.push(
    { installation_hash: "h1", subject_code: "CS6204", reported_at: ms91DaysAgo },
    { installation_hash: "h2", subject_code: "CS6204", reported_at: ms10DaysAgo }
  );
  db.state.studyGuideRefreshRequests.push(
    { installation_hash: "h1", subject_code: "CS6204", requested_at: ms91DaysAgo },
    { installation_hash: "h2", subject_code: "CS6204", requested_at: ms10DaysAgo }
  );
  db.state.contributorKeys.push(
    { key_id: "stuck", in_flight_count: 1, updated_at: iso6MinAgo, last_activity_at: iso10DaysAgo },
    { key_id: "active", in_flight_count: 1, updated_at: iso1MinAgo, last_activity_at: iso10DaysAgo }
  );

  await worker.scheduled({}, env);

  assert.deepEqual(db.state.telemetryEvents.map((r) => r.id), [2]);
  assert.deepEqual(db.state.unknownSignatures.map((r) => r.signature), ["new-sig"]);
  assert.deepEqual(db.state.bugReports.map((r) => r.id), [2]);
  assert.deepEqual(db.state.anomalyReports.map((r) => r.id), [2]);
  assert.deepEqual(db.state.courseReviewabilityReports.map((r) => r.installation_hash), ["h2"]);
  assert.deepEqual(db.state.studyGuideRefreshRequests.map((r) => r.installation_hash), ["h2"]);
  assert.equal(db.state.accountTransfers.length, 1, "scheduled() must never delete unconsumed account_transfers");
  assert.equal(db.state.contributorKeys.find((k) => k.key_id === "stuck").in_flight_count, 0);
  assert.equal(db.state.contributorKeys.find((k) => k.key_id === "active").in_flight_count, 1);
}

// 9. End-to-end CLI pagination (import-d1-export.mjs) and triage export/ack (export-d1-triage.mjs)
{
  let ackedTriageBody = null;
  const exportRequests = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && reqUrl.pathname === "/v1/export") {
      const afterId = Number(reqUrl.searchParams.get("afterId") || 0);
      exportRequests.push(afterId);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (afterId === 0) {
        res.end(JSON.stringify({ maxId: 150, hasMore: true, subjects: {} }));
      } else {
        // Trailing empty page must NOT reset overallMaxId back to 0
        res.end(JSON.stringify({ maxId: 0, hasMore: false, subjects: {} }));
      }
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/v1/triage/export") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          exportedAt: "2026-12-17T00:00:00.000Z",
          bugReports: [{ id: 12, title: "Bug 12" }],
          anomalyReports: [],
          unknownSignatures: [],
          studyGuideRefreshRequests: [{ subjectCode: "CS6204", requestedAt: 1790000000000 }],
          cursors: { maxBugId: 12, maxAnomalyId: 0, latestUnknownAt: "", latestRefreshAt: 1790000000000 },
          hasMore: false,
        })
      );
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/v1/triage/ack") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        ackedTriageBody = JSON.parse(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, acked: ackedTriageBody }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const ghOut = path.join(os.tmpdir(), `amaes-gh-out-${process.pid}-${Date.now()}.txt`);
  try {
    const dbRoot = path.join(relayDir, "..");
    await execFileAsync("node", ["scripts/import-d1-export.mjs"], {
      cwd: dbRoot,
      env: {
        ...process.env,
        RELAY_BASE_URL: `http://127.0.0.1:${port}`,
        EXPORT_SECRET: "cli-test-secret",
        GITHUB_OUTPUT: ghOut,
      },
      encoding: "utf8",
    });
    assert.deepEqual(exportRequests, [0, 150]);
    const ghOutputText = fs.readFileSync(ghOut, "utf8");
    assert.match(ghOutputText, /^max_id=150$/m);
    assert.match(ghOutputText, /^has_more=false$/m);

    const { stdout: triageOut } = await execFileAsync("node", ["scripts/export-d1-triage.mjs", "--ack"], {
      cwd: dbRoot,
      env: {
        ...process.env,
        RELAY_BASE_URL: `http://127.0.0.1:${port}`,
        EXPORT_SECRET: "cli-test-secret",
        GITHUB_OUTPUT: ghOut,
      },
      encoding: "utf8",
    });
    const triageSummary = JSON.parse(triageOut);
    assert.deepEqual(triageSummary.study_guide_refresh_courses, ["CS6204"]);
    assert.equal(triageSummary.acknowledged, true);
    assert.deepEqual(ackedTriageBody, { maxBugId: 12, latestRefreshAt: 1790000000000 });
  } finally {
    fs.rmSync(ghOut, { force: true });
    server.closeAllConnections?.();
    server.close();
  }
}

console.log("Relay triage, pagination, CORS, bounded JSON, rate limit, and scheduled TTL tests PASSED");
