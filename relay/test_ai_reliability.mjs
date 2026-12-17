import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const relayDir = path.dirname(fileURLToPath(import.meta.url));
const workerSource = fs.readFileSync(path.join(relayDir, "worker.js"), "utf8");
const readmeSource = fs.readFileSync(path.join(relayDir, "README.md"), "utf8");
const migration0006 = fs.readFileSync(
  path.join(relayDir, "..", "migrations", "0006_contributor_pool_selection_index.sql"),
  "utf8"
);

// 1. Static assertions: Jev removal & 0006 migration
for (const forbidden of [/\/ai\/jev/i, /handleJevProxyRequest/i, /TYPESAFE_API_KEY/i, /api\.typesafe\.ai/i, /\bjev\b/i, /systemone/i]) {
  assert.doesNotMatch(workerSource, forbidden, `worker.js must not match ${forbidden}`);
  assert.doesNotMatch(readmeSource, forbidden, `README.md must not match ${forbidden}`);
}
assert.match(migration0006, /idx_contributor_keys_community_pool/);
assert.match(migration0006, /idx_contributor_keys_owner_active/);

function createHarness(initialNow = 1_800_000_000_000) {
  let fakeNow = initialNow;
  const keyRows = new Map();
  const ownerUsageRows = new Map();
  const upstreamCalls = [];
  let upstreamResponder = async () => new Response(JSON.stringify({}), { status: 500 });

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
    fetch: async (url, init = {}) => {
      const reqInfo = {
        url: String(url),
        headers: init.headers || {},
        body: init.body ? JSON.parse(init.body) : null
      };
      upstreamCalls.push(reqInfo);
      return upstreamResponder(reqInfo);
    }
  });

  vm.runInContext(
    workerSource.replace("export default {", "globalThis.worker = {"),
    context,
    { filename: "worker.js" }
  );

  const db = {
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      function execute(params = []) {
        return {
          async run() {
            if (normalized.startsWith("INSERT INTO contributor_gemini_keys")) {
              const [
                keyId, ownerHash, encryptedKey, iv, mode, provider, modelHint, baseUrl,
                consentedAt, createdAt, updatedAt, lastActivityAt, leaseUntil,
                keyWindowStartedAt, ownerWindowStartedAt, dailyWindowStartedAt
              ] = params;
              keyRows.set(keyId, {
                key_id: keyId,
                owner_hash: ownerHash,
                encrypted_key: encryptedKey,
                iv,
                mode,
                provider,
                model_hint: modelHint,
                base_url: baseUrl,
                paused_by_owner: 0,
                cooldown_until: null,
                consented_at: consentedAt,
                created_at: createdAt,
                updated_at: updatedAt,
                last_activity_at: lastActivityAt,
                lease_until: leaseUntil,
                revoked_at: null,
                key_window_started_at: keyWindowStartedAt,
                key_window_count: 0,
                owner_window_started_at: ownerWindowStartedAt,
                owner_window_count: 0,
                daily_window_started_at: dailyWindowStartedAt,
                daily_community_count: 0,
                in_flight_count: 0
              });
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET revoked_at = ?, updated_at = ?")) {
              const [revokedAt, updatedAt, keyId, ownerHash] = params;
              const row = keyRows.get(keyId);
              if (!row || row.owner_hash !== ownerHash || row.revoked_at !== null) return { meta: { changes: 0 } };
              row.revoked_at = revokedAt;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET cooldown_until = ?, revoked_at =")) {
              const [cooldownUntil, revokedAt, updatedAt, keyId] = params;
              const row = keyRows.get(keyId);
              if (!row) return { meta: { changes: 0 } };
              row.cooldown_until = cooldownUntil;
              if (row.revoked_at === null) row.revoked_at = revokedAt;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET cooldown_until = ?, updated_at = ?")) {
              const [cooldownUntil, updatedAt, keyId] = params;
              const row = keyRows.get(keyId);
              if (!row) return { meta: { changes: 0 } };
              row.cooldown_until = cooldownUntil;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET in_flight_count = in_flight_count + 1")) {
              const [
                keyWindowReset1, win1, keyWindowReset2,
                isComm1, win2,
                isComm2, keyDailyReset1, isComm3,
                updatedAt,
                keyId, skipIdleCheck, nowWin, cutoffIso,
                maxInFlight, allowMinute, maxRpm, allowDaily, keyDailyLimit
              ] = params;
              const row = keyRows.get(keyId);
              if (!row || row.revoked_at !== null) return { meta: { changes: 0 } };
              const idleOk = skipIdleCheck || (
                Number(row.paused_by_owner || 0) === 0 &&
                (row.cooldown_until === null || row.cooldown_until <= nowWin) &&
                row.last_activity_at <= cutoffIso
              );
              const inFlightOk = row.in_flight_count < maxInFlight;
              const rpmOk = allowMinute || row.key_window_count < maxRpm;
              const dailyOk = allowDaily || row.daily_community_count < keyDailyLimit;
              if (!idleOk || !inFlightOk || !rpmOk || !dailyOk) return { meta: { changes: 0 } };
              row.in_flight_count += 1;
              if (keyWindowReset1) row.key_window_started_at = win1;
              row.key_window_count = keyWindowReset2 ? 1 : row.key_window_count + 1;
              if (isComm1) row.daily_window_started_at = win2;
              if (isComm2 && keyDailyReset1) row.daily_community_count = 1;
              else if (isComm3) row.daily_community_count += 1;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET in_flight_count = CASE")) {
              const [updatedAt, keyId] = params;
              const row = keyRows.get(keyId);
              if (!row) return { meta: { changes: 0 } };
              row.in_flight_count = row.in_flight_count > 0 ? row.in_flight_count - 1 : 0;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET last_activity_at = ?, lease_until = ?, updated_at = ?")) {
              const [lastActivityAt, leaseUntil, updatedAt, keyId, ownerHash] = params;
              const row = keyRows.get(keyId);
              if (!row || row.owner_hash !== ownerHash || row.revoked_at !== null) return { meta: { changes: 0 } };
              row.last_activity_at = lastActivityAt;
              row.lease_until = leaseUntil;
              row.updated_at = updatedAt;
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("INSERT INTO contributor_owner_usage")) {
              const [ownerHash, win1, win2] = params;
              if (!ownerUsageRows.has(ownerHash)) {
                ownerUsageRows.set(ownerHash, {
                  owner_hash: ownerHash,
                  window_started_at: win1,
                  window_count: 1,
                  daily_window_started_at: win2,
                  daily_count: 1
                });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
            if (normalized.startsWith("UPDATE contributor_owner_usage")) {
              const [minReset1, win1, minReset2, dayReset1, win2, dayReset2, ownerHash, allowMin, maxRpm, allowDay, maxDaily] = params;
              const row = ownerUsageRows.get(ownerHash);
              if (!row) return { meta: { changes: 0 } };
              if (!(allowMin || row.window_count < maxRpm) || !(allowDay || row.daily_count < maxDaily)) {
                return { meta: { changes: 0 } };
              }
              if (minReset1) row.window_started_at = win1;
              row.window_count = minReset2 ? 1 : row.window_count + 1;
              if (dayReset1) row.daily_window_started_at = win2;
              row.daily_count = dayReset2 ? 1 : row.daily_count + 1;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          },
          async first() {
            if (normalized.startsWith("SELECT COUNT(*) AS active_count FROM contributor_gemini_keys WHERE owner_hash = ? AND revoked_at IS NULL")) {
              const [ownerHash] = params;
              let activeCount = 0;
              for (const row of keyRows.values()) {
                if (row.owner_hash === ownerHash && row.revoked_at === null) {
                  activeCount += 1;
                }
              }
              return { active_count: activeCount };
            }
            if (normalized.startsWith("SELECT * FROM contributor_gemini_keys WHERE key_id = ? AND owner_hash = ?")) {
              const [keyId, ownerHash] = params;
              const row = keyRows.get(keyId);
              if (!row || row.owner_hash !== ownerHash || row.revoked_at !== null) return null;
              return { ...row };
            }
            if (normalized.startsWith("SELECT window_started_at, window_count, daily_window_started_at, daily_count FROM contributor_owner_usage")) {
              const row = ownerUsageRows.get(params[0]);
              return row ? { ...row } : null;
            }
            return null;
          },
          async all() {
            if (normalized.startsWith("SELECT * FROM contributor_gemini_keys WHERE mode IN ('contributor', 'community')")) {
              const hasProvider = normalized.includes("COALESCE(provider, 'gemini') = ?");
              const [
                nowIso,
                cutoffIso,
                maxInFlight,
                minuteCutoffIso,
                maxRpm,
                dayCutoffIso,
                communityDailyLimit,
                contributorDailyLimit,
                ...rest
              ] = params;
              const requestedProvider = hasProvider ? rest[0] : "";
              const orderDayCutoffIso = hasProvider ? rest[1] : rest[0];
              const effectiveDaily = (r) =>
                (!r.daily_window_started_at || r.daily_window_started_at <= orderDayCutoffIso)
                  ? 0
                  : Number(r.daily_community_count || 0);
              const matches = Array.from(keyRows.values())
                .filter(r =>
                  (r.mode === "contributor" || r.mode === "community") &&
                  r.revoked_at === null &&
                  Number(r.paused_by_owner || 0) === 0 &&
                  (r.cooldown_until === null || r.cooldown_until <= nowIso) &&
                  r.last_activity_at <= cutoffIso &&
                  r.in_flight_count < maxInFlight &&
                  (!r.key_window_started_at || r.key_window_started_at <= minuteCutoffIso || r.key_window_count < maxRpm) &&
                  (Number(r.daily_community_count || 0) === 0 || !r.daily_window_started_at || r.daily_window_started_at <= dayCutoffIso || r.daily_community_count < (r.mode === "community" ? communityDailyLimit : contributorDailyLimit)) &&
                  (!requestedProvider || (r.provider || "gemini") === requestedProvider)
                )
                .sort((a, b) =>
                  (effectiveDaily(a) - effectiveDaily(b)) ||
                  (a.in_flight_count - b.in_flight_count) ||
                  a.last_activity_at.localeCompare(b.last_activity_at)
                )
                .slice(0, 20)
                .map(r => ({ ...r }));
              return { results: matches };
            }
            return { results: [] };
          }
        };
      }
      return {
        bind: (...params) => execute(params),
        run: () => execute([]).run(),
        first: () => execute([]).first(),
        all: () => execute([]).all()
      };
    }
  };

  const env = {
    DB: db,
    GEMINI_KEY_ENCRYPTION_SECRET: "ai-reliability-test-secret-32bytes-min",
    GEMINI_SHARED_MODEL: "gemini-2.0-flash"
  };

  return {
    worker: context.worker,
    env,
    keyRows,
    upstreamCalls,
    setResponder(fn) {
      upstreamResponder = fn;
    },
    setNow(ts) {
      fakeNow = ts;
    },
    advanceNow(ms) {
      fakeNow += ms;
    }
  };
}

// 2. Removed /ai/jev and /jev routes return 404 (never fall through to POST /)
{
  const h = createHarness();
  for (const route of ["/ai/jev", "/jev", "/nonexistent-post-path"]) {
    const res = await h.worker.fetch(
      new Request(`https://relay.example${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "hello" })
      }),
      h.env
    );
    assert.equal(res.status, 404, `POST ${route} must return 404`);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.deepEqual(await res.json(), { error: "Not found" });
  }
}

// 3. C1: Gemini 2.5 thinkingConfig, temperature, maxOutputTokens clamp, multi-part extraction, MAX_TOKENS non-quarantine
{
  const h = createHarness();
  const sharedEnv = { ...h.env, GEMINI_SHARED_KEY_1: "AIzaSharedTestKeyC1_123456789012345", GEMINI_SHARED_MODEL: "gemini-2.5-flash" };

  h.setResponder(async (reqInfo) => {
    assert.equal(reqInfo.body.generationConfig.temperature, 0.1);
    assert.equal(reqInfo.body.generationConfig.maxOutputTokens, 128);
    assert.deepEqual(reqInfo.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { thought: true, text: "Internal reasoning" },
                { text: "b. " },
                { text: "ROM" }
              ]
            }
          }
        ]
      }),
      { status: 200 }
    );
  });

  const res = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c1-install-001" },
      body: JSON.stringify({ prompt: "Which memory is non-volatile?" })
    }),
    sharedEnv
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.text, "b. ROM");
  assert.equal(body.modelUsed, "gemini-2.5-flash");

  // Clamping: maxOutputTokens < 16 -> 16, > 2048 -> 2048; Gemini 2.5 Pro omits thinkingConfig
  h.upstreamCalls.length = 0;
  const ownerToken = "owner_c1_pro_test_000000000000000000000";
  const regRes = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({
        provider: "gemini",
        apiKey: "AIzaContribC1ProTestKey1234567890",
        modelHint: "gemini-2.5-pro",
        consent: true,
        mode: "private"
      })
    }),
    h.env
  );
  assert.equal(regRes.status, 201);
  const { keyId: proKeyId } = await regRes.json();

  h.setResponder(async (reqInfo) => {
    assert.equal(reqInfo.body.generationConfig.maxOutputTokens, 2048);
    assert.equal(reqInfo.body.generationConfig.thinkingConfig, undefined);
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ text: "Pro answer" }] } }] }),
      { status: 200 }
    );
  });
  const proRes = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({ prompt: "Explain", mode: "private", keyId: proKeyId, maxOutputTokens: 9999 })
    }),
    h.env
  );
  assert.equal(proRes.status, 200);

  // MAX_TOKENS / SAFETY / RECITATION empty output must NOT quarantine shared key or cool down contributor key
  h.keyRows.get(proKeyId).mode = "community";
  h.keyRows.get(proKeyId).last_activity_at = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  // Use a separate contributor key in community mode
  const regComm = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({
        provider: "gemini",
        apiKey: "AIzaContribC1MaxTokens12345678901",
        consent: true,
        mode: "community"
      })
    }),
    h.env
  );
  assert.equal(regComm.status, 201);
  const { keyId: commKeyId } = await regComm.json();
  h.keyRows.get(commKeyId).last_activity_at = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  for (const finishReason of ["MAX_TOKENS", "SAFETY", "RECITATION"]) {
    h.advanceNow(61_000);
    h.setResponder(async () =>
      new Response(
        JSON.stringify({
          candidates: [{ finishReason, content: { parts: [{ thought: true, text: "thinking..." }] } }]
        }),
        { status: 200 }
      )
    );
    const failRes = await h.worker.fetch(
      new Request("https://relay.example/ai", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AMAES-Installation": `c1-finish-${finishReason}` },
        body: JSON.stringify({ prompt: "Trigger empty finish", maxOutputTokens: 1 })
      }),
      sharedEnv
    );
    assert.equal(failRes.status, 503);
    assert.equal(h.keyRows.get(commKeyId).cooldown_until, null, `${finishReason} must not set cooldown_until`);
    assert.equal(h.keyRows.get(commKeyId).revoked_at, null, `${finishReason} must not revoke key`);
  }

  // Verify shared key was NOT quarantined across those 3 requests: next normal request still uses shared key first
  h.advanceNow(61_000);
  h.upstreamCalls.length = 0;
  h.setResponder(async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Shared ok" }] } }] }), { status: 200 })
  );
  const afterFinishRes = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c1-after-finish" },
      body: JSON.stringify({ prompt: "Still unquarantined?" })
    }),
    sharedEnv
  );
  assert.equal(afterFinishRes.status, 200);
  assert.equal(h.upstreamCalls.length, 1);
  assert.equal(h.upstreamCalls[0].headers["x-goog-api-key"], sharedEnv.GEMINI_SHARED_KEY_1);
}

// 4. C4: 25 keys in D1 where 20 oldest-idle are daily-exhausted and 5 newer keys remain active
{
  const h = createHarness();
  const baseNow = Date.now();
  const activeDayStart = new Date(baseNow - 2 * 60 * 60 * 1000).toISOString();
  const expiredDayStart = new Date(baseNow - 25 * 60 * 60 * 1000).toISOString();

  // Register 25 keys across 5 owners (5 keys per owner)
  const keyIds = [];
  for (let i = 0; i < 25; i += 1) {
    const ownerIdx = Math.floor(i / 5);
    const ownerTok = `owner_c4_pool_${ownerIdx}_00000000000000000000000`;
    const reg = await h.worker.fetch(
      new Request("https://relay.example/keys/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTok },
        body: JSON.stringify({
          provider: "gemini",
          apiKey: `AIzaPoolKey_${String(i).padStart(2, "0")}_123456789012345678`,
          consent: true,
          mode: i % 2 === 0 ? "community" : "contributor"
        })
      }),
      h.env
    );
    assert.equal(reg.status, 201);
    const { keyId } = await reg.json();
    keyIds.push(keyId);
    const row = h.keyRows.get(keyId);
    // Older i = older last_activity_at (oldest-idle)
    row.last_activity_at = new Date(baseNow - (60 - i) * 60 * 1000).toISOString();
    if (i < 20) {
      // Exhausted within active 24h window
      row.daily_window_started_at = activeDayStart;
      row.daily_community_count = row.mode === "community" ? 10 : 20;
    } else {
      row.daily_window_started_at = activeDayStart;
      row.daily_community_count = 1;
    }
  }

  h.setResponder(async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Pool ok" }] } }] }), { status: 200 })
  );
  const res = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c4-install-001" },
      body: JSON.stringify({ prompt: "Select from non-exhausted keys" })
    }),
    h.env
  );
  assert.equal(res.status, 200, "20 exhausted oldest-idle keys must not starve the 5 remaining active keys");
  assert.equal((await res.json()).text, "Pool ok");

  // Also verify a key with expired daily_window_started_at (>24h) is selected even if daily_community_count >= limit
  const recycledKeyId = keyIds[0];
  h.keyRows.get(recycledKeyId).daily_window_started_at = expiredDayStart;
  h.advanceNow(61_000);
  h.upstreamCalls.length = 0;
  const res2 = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c4-install-002" },
      body: JSON.stringify({ prompt: "Expired window key should sort first (effective daily 0)" })
    }),
    h.env
  );
  assert.equal(res2.status, 200);
  assert.equal(h.upstreamCalls[0].headers["x-goog-api-key"], "AIzaPoolKey_00_123456789012345678");
  assert.equal(h.keyRows.get(recycledKeyId).daily_community_count, 1);

  // Minute-exhausted key within 60s window must be filtered out in SQL
  h.keyRows.get(recycledKeyId).key_window_started_at = new Date(Date.now() - 10_000).toISOString();
  h.keyRows.get(recycledKeyId).key_window_count = 5;
  h.advanceNow(1000);
  h.upstreamCalls.length = 0;
  const res3 = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c4-install-003" },
      body: JSON.stringify({ prompt: "Minute-exhausted key should be skipped" })
    }),
    h.env
  );
  assert.equal(res3.status, 200);
  assert.notEqual(h.upstreamCalls[0].headers["x-goog-api-key"], "AIzaPoolKey_00_123456789012345678");
}

// 5. C5: Gemini 400 invalid-key auto-revocation, 404 fallback & non-revocation, /keys/register rate limits & active key cap
{
  const h = createHarness();
  const ownerToken = "owner_c5_auth_test_000000000000000000000";
  const regRes = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({
        provider: "gemini",
        apiKey: "AIzaInvalid400TestKey12345678901",
        consent: true,
        mode: "community"
      })
    }),
    h.env
  );
  assert.equal(regRes.status, 201);
  const { keyId: badKeyId } = await regRes.json();
  h.keyRows.get(badKeyId).last_activity_at = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  // 404 fallback on default model succeeds on gemini-2.5-flash without revoking
  h.upstreamCalls.length = 0;
  h.setResponder(async (reqInfo) => {
    if (reqInfo.url.includes("gemini-2.0-flash")) {
      return new Response(JSON.stringify({ error: { code: 404, message: "Not found" } }), { status: 404 });
    }
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Fallback model ok" }] } }] }), { status: 200 });
  });
  const ok404Fallback = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c5-404-fallback" },
      body: JSON.stringify({ prompt: "404 fallback" })
    }),
    h.env
  );
  assert.equal(ok404Fallback.status, 200);
  const ok404Json = await ok404Fallback.json();
  assert.equal(ok404Json.modelUsed, "gemini-2.5-flash");
  assert.equal(h.keyRows.get(badKeyId).revoked_at, null);

  // All models 404 -> 503 without revoking key
  h.advanceNow(61_000);
  h.setResponder(async () => new Response(JSON.stringify({ error: { code: 404, message: "Not found" } }), { status: 404 }));
  const all404Res = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c5-all-404" },
      body: JSON.stringify({ prompt: "All 404" })
    }),
    h.env
  );
  assert.equal(all404Res.status, 503);
  assert.equal(h.keyRows.get(badKeyId).revoked_at, null, "404 must never auto-revoke key");

  // Non-auth 400 -> must NOT revoke key
  h.keyRows.get(badKeyId).cooldown_until = null;
  h.advanceNow(61_000);
  h.setResponder(async () =>
    new Response(
      JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid JSON payload received" } }),
      { status: 400 }
    )
  );
  const nonAuth400Res = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c5-non-auth-400" },
      body: JSON.stringify({ prompt: "Bad request" })
    }),
    h.env
  );
  assert.equal(nonAuth400Res.status, 503);
  assert.equal(h.keyRows.get(badKeyId).revoked_at, null, "Non-auth 400 must not revoke key");

  // Gemini 400 API_KEY_INVALID -> auto-revokes contributor key and quarantines shared key
  h.keyRows.get(badKeyId).cooldown_until = null;
  h.advanceNow(61_000);
  const sharedAndContribEnv = { ...h.env, GEMINI_SHARED_KEY_1: "AIzaDeadShared400Key1234567890123" };
  h.setResponder(async () =>
    new Response(
      JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "API key not valid. Please pass a valid API key.",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }]
        }
      }),
      { status: 400 }
    )
  );
  const invalid400Res = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c5-invalid-400" },
      body: JSON.stringify({ prompt: "Dead 400 key" })
    }),
    sharedAndContribEnv
  );
  assert.equal(invalid400Res.status, 503);
  assert.ok(h.keyRows.get(badKeyId).revoked_at, "Gemini 400 API_KEY_INVALID must auto-revoke contributor key");
  assert.ok(Date.parse(h.keyRows.get(badKeyId).cooldown_until) > Date.now() + 60 * 60 * 1000);

  // Confirm GEMINI_SHARED_KEY_1 is quarantined on subsequent request (even 5m later)
  h.advanceNow(5 * 60 * 1000);
  h.upstreamCalls.length = 0;
  await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Installation": "c5-shared-quarantined" },
      body: JSON.stringify({ prompt: "Should skip quarantined shared key" })
    }),
    sharedAndContribEnv
  );
  assert.equal(h.upstreamCalls.length, 0, "Quarantined shared key must not be called during 24h cooldown");

  // /keys/register active key cap (5) + owner rate limit (10/hr) + IP rate limit (30/min)
  const capOwner = "owner_c5_cap_test_0000000000000000000000";
  let firstCapKeyId = "";
  for (let i = 0; i < 5; i += 1) {
    const r = await h.worker.fetch(
      new Request("https://relay.example/keys/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
          "X-AMAES-Owner-Token": capOwner
        },
        body: JSON.stringify({ provider: "gemini", apiKey: `AIzaCapTestKey_${i}_123456789012345`, consent: true, mode: "private" })
      }),
      h.env
    );
    assert.equal(r.status, 201);
    if (i === 0) firstCapKeyId = (await r.json()).keyId;
  }
  const sixthRes = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.10",
        "X-AMAES-Owner-Token": capOwner
      },
      body: JSON.stringify({ provider: "gemini", apiKey: "AIzaCapTestKey_6_123456789012345", consent: true, mode: "private" })
    }),
    h.env
  );
  assert.equal(sixthRes.status, 429, "6th active key for same owner must return 429");

  // Revoke one key, then register until owner rate limit (10/hr) hits 429
  await h.worker.fetch(
    new Request("https://relay.example/keys/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": capOwner },
      body: JSON.stringify({ keyId: firstCapKeyId })
    }),
    h.env
  );
  // Already consumed 6 owner rate-limit slots (5 succeeded + 1 hit active cap after ownerRl check); 4 more allowed, 11th returns 429
  for (let i = 7; i <= 10; i += 1) {
    const r = await h.worker.fetch(
      new Request("https://relay.example/keys/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.11",
          "X-AMAES-Owner-Token": capOwner
        },
        body: JSON.stringify({ provider: "gemini", apiKey: `AIzaCapTestKey_${i}_123456789012345`, consent: true, mode: "private" })
      }),
      h.env
    );
    assert.equal(r.status, 201);
    const { keyId: tempId } = await r.json();
    await h.worker.fetch(
      new Request("https://relay.example/keys/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": capOwner },
        body: JSON.stringify({ keyId: tempId })
      }),
      h.env
    );
  }
  const eleventhOwnerRes = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.11",
        "X-AMAES-Owner-Token": capOwner
      },
      body: JSON.stringify({ provider: "gemini", apiKey: "AIzaCapTestKey_11_12345678901234", consent: true, mode: "private" })
    }),
    h.env
  );
  assert.equal(eleventhOwnerRes.status, 429, "11th registration in 1h for same owner must return 429");

  // IP rate limit: 30/min from same IP across distinct owners
  for (let i = 0; i < 30; i += 1) {
    const ipOwner = `owner_ip_rl_${String(i).padStart(2, "0")}_000000000000000000000`;
    const r = await h.worker.fetch(
      new Request("https://relay.example/keys/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.77",
          "X-AMAES-Owner-Token": ipOwner
        },
        body: JSON.stringify({ provider: "gemini", apiKey: `AIzaIpRlKey_${String(i).padStart(2, "0")}_1234567890123456`, consent: true, mode: "private" })
      }),
      h.env
    );
    assert.equal(r.status, 201);
  }
  const ipLimitedRes = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.77",
        "X-AMAES-Owner-Token": "owner_ip_rl_31_000000000000000000000"
      },
      body: JSON.stringify({ provider: "gemini", apiKey: "AIzaIpRlKey_31_1234567890123456", consent: true, mode: "private" })
    }),
    h.env
  );
  assert.equal(ipLimitedRes.status, 429);
  assert.ok(Number(ipLimitedRes.headers.get("Retry-After")) >= 1);
}

// 6. C6: modelHint validation, models/ normalization, and legacy incompatible row fallback
{
  const h = createHarness();
  const ownerToken = "owner_c6_model_hint_0000000000000000000";

  // Reject incompatible modelHints
  for (const [provider, apiKey, modelHint] of [
    ["gemini", "AIzaC6RejectKey12345678901234567890", "gpt-4o-mini"],
    ["anthropic", "sk-ant-c6rejectkey_12345678901234567", "gemini-2.0-flash"],
    ["openai", "sk-proj-c6rejectkey_1234567890123456", "claude-3-5-haiku-latest"]
  ]) {
    const badRes = await h.worker.fetch(
      new Request("https://relay.example/keys/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
        body: JSON.stringify({ provider, apiKey, modelHint, consent: true, mode: "private" })
      }),
      h.env
    );
    assert.equal(badRes.status, 400);
    assert.deepEqual(await badRes.json(), { error: "Incompatible modelHint for selected provider" });
  }

  // Normalize leading models/ on Gemini
  const normReg = await h.worker.fetch(
    new Request("https://relay.example/keys/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({
        provider: "gemini",
        apiKey: "AIzaC6ModelsPrefixKey123456789012",
        modelHint: "models/gemini-2.5-flash",
        consent: true,
        mode: "private"
      })
    }),
    h.env
  );
  assert.equal(normReg.status, 201);
  const { keyId: normKeyId } = await normReg.json();
  assert.equal(h.keyRows.get(normKeyId).model_hint, "gemini-2.5-flash");

  h.upstreamCalls.length = 0;
  h.setResponder(async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "Normalized ok" }] } }] }), { status: 200 })
  );
  const normAi = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({ prompt: "Test normalized URL", mode: "private", keyId: normKeyId })
    }),
    h.env
  );
  assert.equal(normAi.status, 200);
  assert.ok(h.upstreamCalls[0].url.includes("/models/gemini-2.5-flash:generateContent"));
  assert.ok(!h.upstreamCalls[0].url.includes("models%2F"));

  // Legacy poisoned D1 row (provider: gemini, model_hint: gpt-4o-mini) falls back to gemini-2.0-flash
  h.keyRows.get(normKeyId).model_hint = "gpt-4o-mini";
  h.upstreamCalls.length = 0;
  const legacyAi = await h.worker.fetch(
    new Request("https://relay.example/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
      body: JSON.stringify({ prompt: "Legacy fallback", mode: "private", keyId: normKeyId })
    }),
    h.env
  );
  assert.equal(legacyAi.status, 200);
  const legacyJson = await legacyAi.json();
  assert.equal(legacyJson.modelUsed, "gemini-2.0-flash");
  assert.ok(h.upstreamCalls[0].url.includes("/models/gemini-2.0-flash:generateContent"));
}

console.log("AI reliability relay tests passed");
