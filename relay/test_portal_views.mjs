import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const relayDir = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(relayDir, "worker.js");
const migrationPath = path.join(relayDir, "..", "migrations", "0007_portal_pageviews.sql");

const workerSource = fs.readFileSync(workerPath, "utf8");
const migrationSql = fs.readFileSync(migrationPath, "utf8");

// 1. Static schema & hardening invariants for 0007_portal_pageviews.sql
assert.ok(migrationSql.includes("CREATE TABLE IF NOT EXISTS portal_monthly_stats"), "0007 migration must define portal_monthly_stats");
assert.ok(migrationSql.includes("CREATE TABLE IF NOT EXISTS portal_view_dedupe"), "0007 migration must define portal_view_dedupe");
assert.ok(migrationSql.includes("idx_portal_view_dedupe_expires_at"), "0007 migration must index portal_view_dedupe(expires_at)");

function createWorkerInstance(initialNow = Date.UTC(2026, 11, 21, 10, 0, 0)) {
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
    Blob,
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
    advanceMs(ms) {
      fakeNow += ms;
    },
    getNow() {
      return fakeNow;
    },
  };
}

function createPortalViewsMockDb() {
  const state = {
    monthlyStats: [],
    dedupeKeys: new Map(), // dedupe_key -> expires_at
    throwOnPortalDb: false,
  };

  const db = {
    state,
    prepare(sql) {
      const norm = String(sql || "").replace(/\s+/g, " ").trim();
      function makeRunner(params = []) {
        return {
          async run() {
            if (state.throwOnPortalDb && (norm.includes("portal_view_dedupe") || norm.includes("portal_monthly_stats"))) {
              throw new Error("INTERNAL_D1_FAILURE_SECRET");
            }
            if (norm.startsWith("INSERT OR IGNORE INTO portal_view_dedupe")) {
              const [dedupeKey, expiresAt] = params;
              if (state.dedupeKeys.has(dedupeKey)) {
                return { meta: { changes: 0 } };
              }
              state.dedupeKeys.set(dedupeKey, Number(expiresAt));
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO portal_monthly_stats")) {
              // Supports both literal 'page'/'subject' or bound metric_type
              let month, metricType, metricKey, updatedAt;
              if (params.length === 3) {
                if (norm.includes("'page'")) {
                  [month, metricKey, updatedAt] = params;
                  metricType = "page";
                } else {
                  [month, metricKey, updatedAt] = params;
                  metricType = "subject";
                }
              } else {
                [month, metricType, metricKey, updatedAt] = params;
              }
              const existing = state.monthlyStats.find(
                (r) => r.month === month && r.metric_type === metricType && r.metric_key === metricKey
              );
              if (existing) {
                existing.views += 1;
                existing.updated_at = updatedAt;
              } else {
                state.monthlyStats.push({
                  month,
                  metric_type: metricType,
                  metric_key: metricKey,
                  views: 1,
                  updated_at: updatedAt,
                });
              }
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("DELETE FROM portal_view_dedupe WHERE expires_at < ?")) {
              const [cutoff] = params;
              let removed = 0;
              for (const [k, exp] of state.dedupeKeys.entries()) {
                if (exp < cutoff) {
                  state.dedupeKeys.delete(k);
                  removed += 1;
                }
              }
              return { meta: { changes: removed } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (state.throwOnPortalDb && (norm.includes("portal_view_dedupe") || norm.includes("portal_monthly_stats"))) {
              throw new Error("INTERNAL_D1_FAILURE_SECRET");
            }
            return null;
          },
          async all() {
            if (state.throwOnPortalDb && norm.includes("portal_monthly_stats")) {
              throw new Error("INTERNAL_D1_FAILURE_SECRET");
            }
            if (norm.includes("FROM portal_monthly_stats")) {
              const hasMonthFilter = norm.includes("WHERE month = ?");
              const targetMonth = hasMonthFilter ? params[0] : null;
              const rows = state.monthlyStats
                .filter((r) => !targetMonth || r.month === targetMonth)
                .map((r) => ({ ...r }))
                .sort((a, b) =>
                  a.month.localeCompare(b.month) ||
                  a.metric_type.localeCompare(b.metric_type) ||
                  a.metric_key.localeCompare(b.metric_key)
                );
              return { results: rows };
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

const PORTAL_ORIGIN = "https://study-tool-amaes.pages.dev";
const HUMAN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36";

function makeViewRequest(bodyObj, opts = {}) {
  const headers = new Headers();
  if (opts.origin !== null) {
    headers.set("Origin", opts.origin ?? PORTAL_ORIGIN);
  }
  if (opts.ua !== null) {
    headers.set("User-Agent", opts.ua ?? HUMAN_UA);
  }
  if (opts.ip) {
    headers.set("CF-Connecting-IP", opts.ip);
  }
  headers.set("Content-Type", opts.contentType || "text/plain;charset=UTF-8");
  const rawBody = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
  return new Request("https://relay.example/v1/portal-views", {
    method: opts.method || "POST",
    headers,
    body: opts.method === "OPTIONS" ? undefined : rawBody,
  });
}

// 2. OPTIONS /v1/portal-views strict CORS preflight headers
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db };

  const optRes = await worker.fetch(
    new Request("https://relay.example/v1/portal-views", {
      method: "OPTIONS",
      headers: { Origin: PORTAL_ORIGIN },
    }),
    env
  );
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), PORTAL_ORIGIN);
  assert.match(optRes.headers.get("Vary") || "", /\bOrigin\b/);
  assert.match(optRes.headers.get("Access-Control-Allow-Methods") || "", /POST/);

  const customEnv = { DB: db, PORTAL_ORIGIN: "https://custom.amaes.example" };
  const customOpt = await worker.fetch(
    new Request("https://relay.example/v1/portal-views", {
      method: "OPTIONS",
      headers: { Origin: "https://custom.amaes.example" },
    }),
    customEnv
  );
  assert.equal(customOpt.status, 204);
  assert.equal(customOpt.headers.get("Access-Control-Allow-Origin"), "https://custom.amaes.example");
}

// 3. Valid POST /v1/portal-views (home, course, program) with text/plain body
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db, PORTAL_VIEW_SALT: "test-salt" };

  const homeRes = await worker.fetch(
    makeViewRequest({ pageType: "home" }, { ip: "198.51.100.10" }),
    env
  );
  assert.equal(homeRes.status, 202);
  assert.equal(homeRes.headers.get("Access-Control-Allow-Origin"), PORTAL_ORIGIN);
  assert.match(homeRes.headers.get("Vary") || "", /\bOrigin\b/);
  const homeData = await homeRes.json();
  assert.equal(homeData.success, true);
  assert.equal(homeData.counted, true);
  assert.equal(homeData.month, "2026-12");
  assert.equal(homeData.pageType, "home");

  const courseRes = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "it6205a" }, { ip: "198.51.100.10" }),
    env
  );
  assert.equal(courseRes.status, 202);
  const courseData = await courseRes.json();
  assert.equal(courseData.counted, true);
  assert.equal(courseData.subjectCode, "IT6205A");

  const programRes = await worker.fetch(
    makeViewRequest({ pageType: "program", programSlug: "information-technology" }, { ip: "198.51.100.10" }),
    env
  );
  assert.equal(programRes.status, 202);
  const programData = await programRes.json();
  assert.equal(programData.counted, true);
  assert.equal(programData.pageType, "program");

  // Verify pre-aggregated counters in D1
  const statsRes = await worker.fetch(new Request("https://relay.example/v1/portal-stats"), env);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.months["2026-12"].pages.home, 1);
  assert.equal(stats.months["2026-12"].pages.course, 1);
  assert.equal(stats.months["2026-12"].pages.program, 1);
  assert.equal(stats.months["2026-12"].subjects.IT6205A, 1);
}

// 4. Bot User-Agent and invalid/missing/preview/localhost Origin rejection -> 403
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db };

  for (const botUa of [
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "curl/8.4.0",
    "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
    "Mozilla/5.0 HeadlessChrome/124.0.0.0",
    "",
    null,
  ]) {
    const res = await worker.fetch(
      makeViewRequest({ pageType: "home" }, { ua: botUa, ip: "198.51.100.20" }),
      env
    );
    assert.equal(res.status, 403, `Bot/empty UA "${botUa}" must return 403`);
  }

  for (const badOrigin of [
    null,
    "null",
    "http://localhost:8788",
    "https://preview-abc.study-tool-amaes.pages.dev",
    "https://evil.example.com",
    "http://study-tool-amaes.pages.dev",
  ]) {
    const res = await worker.fetch(
      makeViewRequest({ pageType: "home" }, { origin: badOrigin, ip: "198.51.100.21" }),
      env
    );
    assert.equal(res.status, 403, `Origin "${badOrigin}" must return 403`);
  }
  assert.equal(db.state.monthlyStats.length, 0, "Rejected bots/origins must never touch D1");
}

// 5. 15-minute hashed-IP deduplication
{
  const { worker, advanceMs } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db, PORTAL_VIEW_SALT: "dedupe-salt" };

  const r1 = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "CS6203" }, { ip: "203.0.113.1" }),
    env
  );
  assert.equal(r1.status, 202);
  assert.equal((await r1.json()).counted, true);

  // Same IP + same subject within 15-minute bucket -> 200 deduplicated: true, counted: false
  advanceMs(5 * 60 * 1000);
  const r2 = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "CS6203" }, { ip: "203.0.113.1" }),
    env
  );
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.counted, false);
  assert.equal(d2.deduplicated, true);

  // Different subject from same IP -> 202 counted
  const r3 = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "GE6116" }, { ip: "203.0.113.1" }),
    env
  );
  assert.equal(r3.status, 202);

  // Same subject from different IP -> 202 counted
  const r4 = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "CS6203" }, { ip: "203.0.113.2" }),
    env
  );
  assert.equal(r4.status, 202);

  // Next 15-minute bucket from original IP -> 202 counted
  advanceMs(15 * 60 * 1000);
  const r5 = await worker.fetch(
    makeViewRequest({ pageType: "course", subjectCode: "CS6203" }, { ip: "203.0.113.1" }),
    env
  );
  assert.equal(r5.status, 202);

  const csRow = db.state.monthlyStats.find((r) => r.metric_type === "subject" && r.metric_key === "CS6203");
  assert.equal(csRow.views, 3);
}

// 6. Per-IP-hash rate limit (> 30 hits/min -> 429 with Retry-After)
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db, PORTAL_VIEW_SALT: "rl-salt" };

  for (let i = 0; i < 30; i += 1) {
    // Use invalid pageType or different subjects so dedupe does not short-circuit before RL, or valid distinct courses
    const res = await worker.fetch(
      makeViewRequest({ pageType: "course", subjectCode: `IT${6100 + i}` }, { ip: "198.51.100.77" }),
      env
    );
    assert.equal(res.status, 202, `Hit ${i + 1} should succeed within 30/min limit`);
  }
  const limited = await worker.fetch(
    makeViewRequest({ pageType: "home" }, { ip: "198.51.100.77" }),
    env
  );
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) >= 1);
}

// 7. Strict payload validation -> 400 / 413
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  const env = { DB: db };

  const invalidCases = [
    { pageType: "admin" },
    { pageType: "course" }, // missing subjectCode
    { pageType: "course", subjectCode: "" },
    { pageType: "course", subjectCode: "<script>alert(1)</script>" },
    { pageType: "course", subjectCode: "CS12; DROP TABLE" },
    { pageType: "course", subjectCode: "A" },
    { pageType: "home", subjectCode: "BAD!!" },
    { pageType: "program", programSlug: "../etc/passwd" },
    { pageType: "program", programSlug: "Bad Slug!" },
    "not-valid-json",
    ["not-an-object"],
  ];

  for (let i = 0; i < invalidCases.length; i += 1) {
    const res = await worker.fetch(
      makeViewRequest(invalidCases[i], { ip: `198.51.100.${100 + i}` }),
      env
    );
    assert.equal(res.status, 400, `Invalid payload #${i} must return 400`);
  }

  const tooBig = await worker.fetch(
    makeViewRequest({ pageType: "home", pad: "x".repeat(2500) }, { ip: "198.51.100.150" }),
    env
  );
  assert.equal(tooBig.status, 413);
}

// 8. !env.DB -> 503 and D1 error -> 503 without leaking err.message
{
  const { worker } = createWorkerInstance();
  const noDbEnv = {};

  const postNoDb = await worker.fetch(makeViewRequest({ pageType: "home" }, { ip: "198.51.100.180" }), noDbEnv);
  assert.equal(postNoDb.status, 503);

  const getNoDb = await worker.fetch(new Request("https://relay.example/v1/portal-stats"), noDbEnv);
  assert.equal(getNoDb.status, 503);

  const failingDb = createPortalViewsMockDb();
  failingDb.state.throwOnPortalDb = true;
  const failingEnv = { DB: failingDb };

  const postFail = await worker.fetch(makeViewRequest({ pageType: "home" }, { ip: "198.51.100.181" }), failingEnv);
  assert.equal(postFail.status, 503);
  assert.ok(!(await postFail.text()).includes("INTERNAL_D1_FAILURE_SECRET"));

  const getFail = await worker.fetch(new Request("https://relay.example/v1/portal-stats"), failingEnv);
  assert.equal(getFail.status, 503);
  assert.ok(!(await getFail.text()).includes("INTERNAL_D1_FAILURE_SECRET"));
}

// 9. GET /v1/portal-stats full, ?month=YYYY-MM, invalid ?month -> 400, Cache-Control
{
  const { worker } = createWorkerInstance();
  const db = createPortalViewsMockDb();
  db.state.monthlyStats.push(
    { month: "2026-11", metric_type: "page", metric_key: "home", views: 40, updated_at: "2026-11-30T23:59:00Z" },
    { month: "2026-11", metric_type: "subject", metric_key: "CS6203", views: 15, updated_at: "2026-11-30T23:59:00Z" },
    { month: "2026-12", metric_type: "page", metric_key: "home", views: 60, updated_at: "2026-12-21T10:00:00Z" },
    { month: "2026-12", metric_type: "page", metric_key: "course", views: 25, updated_at: "2026-12-21T10:00:00Z" },
    { month: "2026-12", metric_type: "subject", metric_key: "IT6205A", views: 20, updated_at: "2026-12-21T10:00:00Z" }
  );
  const env = { DB: db };

  const allStatsRes = await worker.fetch(new Request("https://relay.example/v1/portal-stats"), env);
  assert.equal(allStatsRes.status, 200);
  assert.equal(allStatsRes.headers.get("Cache-Control"), "public, max-age=60, s-maxage=120");
  assert.match(allStatsRes.headers.get("Content-Type") || "", /application\/json/);
  const allStats = await allStatsRes.json();
  assert.equal(allStats.schemaVersion, 1);
  assert.equal(allStats.months["2026-11"].pageviews, 40);
  assert.equal(allStats.months["2026-11"].subjects.CS6203, 15);
  assert.equal(allStats.months["2026-12"].pageviews, 85);
  assert.equal(allStats.months["2026-12"].subjects.IT6205A, 20);

  const monthRes = await worker.fetch(new Request("https://relay.example/v1/portal-stats?month=2026-11"), env);
  assert.equal(monthRes.status, 200);
  const monthStats = await monthRes.json();
  assert.deepEqual(Object.keys(monthStats.months), ["2026-11"]);

  for (const badMonth of ["2026-1", "2026/12", "invalid", "26-12"]) {
    const badRes = await worker.fetch(
      new Request(`https://relay.example/v1/portal-stats?month=${encodeURIComponent(badMonth)}`),
      env
    );
    assert.equal(badRes.status, 400, `Invalid month "${badMonth}" must return 400`);
  }
}

// 10. worker.scheduled() prunes expired portal_view_dedupe rows and preserves active ones
{
  const now = Date.UTC(2026, 11, 21, 10, 0, 0);
  const { worker } = createWorkerInstance(now);
  const db = createPortalViewsMockDb();
  db.state.dedupeKeys.set("expired-key-1", now - 1000);
  db.state.dedupeKeys.set("expired-key-2", now - 60_000);
  db.state.dedupeKeys.set("active-key-1", now + 300_000);

  await worker.scheduled({}, { DB: db });
  assert.equal(db.state.dedupeKeys.has("expired-key-1"), false);
  assert.equal(db.state.dedupeKeys.has("expired-key-2"), false);
  assert.equal(db.state.dedupeKeys.has("active-key-1"), true);
}

console.log("Portal views & monthly stats relay tests PASSED");
