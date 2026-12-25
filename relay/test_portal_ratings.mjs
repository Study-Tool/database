import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const relayDir = path.dirname(fileURLToPath(import.meta.url));
const workerPath = path.join(relayDir, "worker.js");
const migrationPath = path.join(relayDir, "..", "migrations", "0014_portal_ratings.sql");

const workerSource = fs.readFileSync(workerPath, "utf8");
const migrationSql = fs.readFileSync(migrationPath, "utf8");

assert.ok(migrationSql.includes("CREATE TABLE IF NOT EXISTS portal_site_ratings"), "0014 migration must define portal_site_ratings");
assert.ok(migrationSql.includes("CREATE TABLE IF NOT EXISTS portal_course_usefulness"), "0014 migration must define portal_course_usefulness");
assert.ok(!/email|user_id|ip_address|comment|message/i.test(migrationSql), "0014 migration must store aggregate counts only without personal identifiers");

function createWorkerInstance(fetchImpl) {
  const context = vm.createContext({
    Response,
    Request,
    URL,
    URLSearchParams,
    Blob,
    TextEncoder,
    TextDecoder,
    Date,
    crypto: webcrypto,
    btoa,
    atob,
    fetch: fetchImpl || (async () => {
      throw new Error("Unexpected network call");
    }),
  });
  vm.runInContext(
    workerSource.replace("export default {", "globalThis.worker = {"),
    context,
    { filename: "worker.js" }
  );
  return context.worker;
}

function createRatingsMockDb() {
  const state = {
    site: null,
    courses: new Map(),
    messages: [],
    throwOnWrite: false,
  };

  const db = {
    state,
    prepare(sql) {
      const norm = String(sql || "").replace(/\s+/g, " ").trim();
      function makeRunner(params = []) {
        return {
          async run() {
            if (state.throwOnWrite) {
              throw new Error("SIMULATED_D1_ERROR");
            }
            if (norm.startsWith("INSERT INTO portal_site_ratings")) {
              const starMatch = norm.match(/star_([1-5])/);
              const starCol = starMatch ? `star_${starMatch[1]}` : "star_5";
              const [score, updatedAt] = params;
              if (!state.site) {
                state.site = {
                  bucket: "global",
                  rating_count: 0,
                  rating_sum: 0,
                  star_1: 0,
                  star_2: 0,
                  star_3: 0,
                  star_4: 0,
                  star_5: 0,
                  updated_at: updatedAt,
                };
              }
              state.site.rating_count += 1;
              state.site.rating_sum += Number(score);
              state.site[starCol] += 1;
              state.site.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO maintainer_messages")) {
              const [id, senderLabel, pagePath, message] = params;
              state.messages.push({ id, category: "site_rating", senderLabel, pagePath, message });
              return { meta: { changes: 1 } };
            }
            if (norm.startsWith("INSERT INTO portal_course_usefulness")) {
              const [subjectCode, yesInc, noInc, updatedAt] = params;
              const existing = state.courses.get(subjectCode) || {
                subject_code: subjectCode,
                useful_yes: 0,
                useful_no: 0,
                updated_at: updatedAt,
              };
              existing.useful_yes += Number(yesInc);
              existing.useful_no += Number(noInc);
              existing.updated_at = updatedAt;
              state.courses.set(subjectCode, existing);
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (norm.includes("FROM portal_site_ratings")) {
              return state.site;
            }
            if (norm.includes("FROM portal_course_usefulness WHERE subject_code")) {
              return state.courses.get(params[0]) || null;
            }
            return null;
          },
          async all() {
            if (norm.includes("FROM portal_course_usefulness")) {
              return {
                results: Array.from(state.courses.values()).sort((a, b) =>
                  a.subject_code.localeCompare(b.subject_code)
                ),
              };
            }
            return { results: [] };
          },
        };
      }
      return {
        bind(...params) {
          return makeRunner(params);
        },
        run: () => makeRunner([]).run(),
        first: () => makeRunner([]).first(),
        all: () => makeRunner([]).all(),
      };
    },
  };

  return db;
}

const ORIGIN = "https://study-tool-amaes.pages.dev";

async function runTests() {
  const worker = createWorkerInstance();
  const db = createRatingsMockDb();
  const env = { DB: db, PORTAL_ORIGIN: ORIGIN };

  // 1. CORS preflight for both endpoints
  for (const ep of ["/v1/portal/site-rating", "/v1/portal/course-usefulness"]) {
    const res = await worker.fetch(new Request(`https://relay.example${ep}`, { method: "OPTIONS" }), env);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), ORIGIN);
  }

  // 2. Reject wrong origin and bot UA
  const badOriginRes = await worker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: "https://evil.example", "User-Agent": "Mozilla/5.0", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 5 }),
    }),
    env
  );
  assert.equal(badOriginRes.status, 403);

  const botRes = await worker.fetch(
    new Request("https://relay.example/v1/portal/course-usefulness", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Googlebot/2.1", "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "ITE6202", useful: true }),
    }),
    env
  );
  assert.equal(botRes.status, 403);

  // 3. Validate site rating scores
  for (const badScore of [0, 6, 3.5, "5", null]) {
    const r = await worker.fetch(
      new Request("https://relay.example/v1/portal/site-rating", {
        method: "POST",
        headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.1", "Content-Type": "application/json" },
        body: JSON.stringify({ score: badScore }),
      }),
      env
    );
    assert.equal(r.status, 400, `Expected 400 for score ${JSON.stringify(badScore)}`);
  }

  // 4. Aggregate site ratings accurately
  const r1 = await worker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.2", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 5 }),
    }),
    env
  );
  assert.equal(r1.status, 201);
  assert.deepEqual(await r1.json(), { ok: true, count: 1, average: 5 });

  const r2 = await worker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.3", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 3 }),
    }),
    env
  );
  assert.equal(r2.status, 201);
  assert.deepEqual(await r2.json(), { ok: true, count: 2, average: 4 });

  // 5. Course usefulness validation & aggregation separated from site rating
  const badCourse = await worker.fetch(
    new Request("https://relay.example/v1/portal/course-usefulness", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.4", "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "../../etc", useful: true }),
    }),
    env
  );
  assert.equal(badCourse.status, 400);

  const u1 = await worker.fetch(
    new Request("https://relay.example/v1/portal/course-usefulness", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.4", "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "ite6202", useful: true }),
    }),
    env
  );
  assert.equal(u1.status, 201);
  assert.deepEqual(await u1.json(), { ok: true, subjectCode: "ITE6202", yes: 1, no: 0 });

  const u2 = await worker.fetch(
    new Request("https://relay.example/v1/portal/course-usefulness", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.5", "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "ITE6202", useful: false }),
    }),
    env
  );
  assert.equal(u2.status, 201);
  assert.deepEqual(await u2.json(), { ok: true, subjectCode: "ITE6202", yes: 1, no: 1 });

  // 6. Summary endpoint returns aggregate-only data for maintainers
  const sumRes = await worker.fetch(
    new Request("https://relay.example/v1/portal/ratings-summary", { method: "GET" }),
    env
  );
  assert.equal(sumRes.status, 200);
  const summary = await sumRes.json();
  assert.equal(summary.siteRating.count, 2);
  assert.equal(summary.siteRating.average, 4);
  assert.equal(summary.siteRating.breakdown[5], 1);
  assert.equal(summary.siteRating.breakdown[3], 1);
  assert.deepEqual(summary.courses.ITE6202, { yes: 1, no: 1 });

  // 7. D1 failure returns honest 503 (never faking success)
  db.state.throwOnWrite = true;
  const failRes = await worker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.9", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 4 }),
    }),
    env
  );
  assert.equal(failRes.status, 503);
  const failJson = await failRes.json();
  assert.equal(failJson.ok, false);

  // 8. Turnstile spam protection enforced when TURNSTILE_SECRET_KEY is configured
  db.state.throwOnWrite = false;
  let tsVerifyCalls = 0;
  const tsWorker = createWorkerInstance(async (url) => {
    assert.ok(String(url).includes("challenges.cloudflare.com/turnstile/v0/siteverify"));
    tsVerifyCalls += 1;
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });
  const tsEnv = { DB: db, PORTAL_ORIGIN: ORIGIN, TURNSTILE_SECRET_KEY: "test-secret" };

  const missingTs = await tsWorker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.11", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 5 }),
    }),
    tsEnv
  );
  assert.equal(missingTs.status, 401);
  assert.equal((await missingTs.json()).requiresVerification, true);

  const courseWithoutTs = await tsWorker.fetch(
    new Request("https://relay.example/v1/portal/course-usefulness", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.12", "Content-Type": "application/json" },
      body: JSON.stringify({ subjectCode: "ITE6202", useful: true }),
    }),
    tsEnv
  );
  assert.equal(courseWithoutTs.status, 201);

  const okTs = await tsWorker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.13", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 5, turnstileToken: "valid-turnstile-token-123456" }),
    }),
    tsEnv
  );
  assert.equal(okTs.status, 201);
  assert.equal(tsVerifyCalls, 1);

  // 9. Optional feedback for any rating (1-5 stars) is routed to maintainer_messages (/mod)
  const lowFbRes = await tsWorker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.14", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 2, feedback: "Missing some BSBA subjects", pagePath: "/", turnstileToken: "valid-turnstile-token-223456" }),
    }),
    tsEnv
  );
  assert.equal(lowFbRes.status, 201);
  const lowFbJson = await lowFbRes.json();
  assert.equal(lowFbJson.feedbackSaved, true);
  assert.equal(db.state.messages.length, 1);
  assert.equal(db.state.messages[0].senderLabel, "Site Rating (2/5)");
  assert.equal(db.state.messages[0].message, "Missing some BSBA subjects");

  const highFbRes = await tsWorker.fetch(
    new Request("https://relay.example/v1/portal/site-rating", {
      method: "POST",
      headers: { Origin: ORIGIN, "User-Agent": "Mozilla/5.0", "CF-Connecting-IP": "198.51.100.15", "Content-Type": "application/json" },
      body: JSON.stringify({ score: 5, feedback: "Super helpful for midterms!", pagePath: "/", turnstileToken: "valid-turnstile-token-323456" }),
    }),
    tsEnv
  );
  assert.equal(highFbRes.status, 201);
  assert.equal((await highFbRes.json()).feedbackSaved, true);
  assert.equal(db.state.messages.length, 2);
  assert.equal(db.state.messages[1].senderLabel, "Site Rating (5/5)");
  assert.equal(db.state.messages[1].message, "Super helpful for midterms!");

  assert.ok(workerSource.includes('"REVIEWS"'), "worker.js must support REVIEWS forum channel");

  console.log("Portal ratings Relay tests PASSED.");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
