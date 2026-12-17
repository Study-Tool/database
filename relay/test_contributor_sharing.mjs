import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const relayDirectory = path.dirname(fileURLToPath(import.meta.url));
const worker = fs.readFileSync(path.join(relayDirectory, "worker.js"), "utf8");
const migration = fs.readFileSync(path.join(relayDirectory, "..", "migrations", "0001_contributor_gemini_keys.sql"), "utf8");
const quotaMigration = fs.readFileSync(path.join(relayDirectory, "..", "migrations", "0002_contributor_quota_reservations.sql"), "utf8");
const multiProviderMigration = fs.readFileSync(path.join(relayDirectory, "..", "migrations", "0004_multiprovider_contributor_keys.sql"), "utf8");

// 1. Static & migration invariants
assert.match(worker, /AES-GCM/);
assert.match(worker, /GEMINI_KEY_ENCRYPTION_SECRET/);
assert.match(worker, /\/keys\/register/);
assert.match(worker, /\/keys\/revoke/);
assert.match(worker, /\/keys\/delete/);
assert.match(worker, /\/keys\/activity/);
assert.match(worker, /CONTRIBUTOR_INACTIVITY_MS = 30 \* 60 \* 1000/);
assert.match(worker, /last_activity_at <= \?/);
assert.match(worker, /last_activity_at < \?/);
assert.match(worker, /cooldown_until/);
assert.match(worker, /paused_by_owner/);
assert.match(worker, /openai_compatible/);
assert.match(worker, /X-AMAES-Owner-Token/);
assert.doesNotMatch(worker, /payload\.ownerToken/);
assert.match(worker, /in_flight_count = in_flight_count \+ 1/);
assert.match(worker, /releaseContributorReservation/);
assert.match(worker, /CONTRIBUTOR_OWNER_DAILY_LIMIT = 100/);
assert.match(worker, /CONTRIBUTOR_KEY_DAILY_LIMIT = 20/);
assert.match(worker, /COMMUNITY_KEY_DAILY_LIMIT = 10/);
assert.match(worker, /\/study-guides\/refresh/);
assert.match(worker, /study_guide_refresh_requests/);
assert.match(worker, /X-AMAES-Installation/);
assert.doesNotMatch(worker, /api\.github\.com/);
assert.doesNotMatch(worker, /console\.log/);

assert.match(migration, /encrypted_key TEXT NOT NULL/);
assert.match(migration, /owner_hash TEXT NOT NULL/);
assert.match(migration, /CREATE TABLE IF NOT EXISTS contributor_owner_usage/);
assert.match(quotaMigration, /ADD COLUMN in_flight_count/);
assert.match(quotaMigration, /ADD COLUMN daily_community_count/);
assert.match(quotaMigration, /ADD COLUMN daily_count/);

assert.match(multiProviderMigration, /ADD COLUMN provider TEXT NOT NULL DEFAULT 'gemini'/);
assert.match(multiProviderMigration, /ADD COLUMN model_hint TEXT/);
assert.match(multiProviderMigration, /ADD COLUMN base_url TEXT/);
assert.match(multiProviderMigration, /ADD COLUMN paused_by_owner INTEGER NOT NULL DEFAULT 0/);
assert.match(multiProviderMigration, /ADD COLUMN cooldown_until TEXT/);
assert.match(multiProviderMigration, /idx_contributor_keys_provider_pool/);

// 2. Behavioral VM tests for 30m inactivity, multi-provider proxy, unified POST /ai, cooldowns, and SSRF guard
const keyRows = new Map();
const ownerUsageRows = new Map();
const upstreamCalls = [];
let upstreamResponder = async () => new Response(JSON.stringify({}), { status: 500 });

const context = vm.createContext({
  Response,
  Request,
  URL,
  TextEncoder,
  TextDecoder,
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
vm.runInContext(worker.replace("export default {", "globalThis.worker = {"), context, { filename: "worker.js" });
const relayWorker = context.worker;

function makeMockDb() {
  return {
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
            if (normalized.startsWith("DELETE FROM contributor_gemini_keys WHERE key_id = ?")) {
              const [keyId, ownerHash] = params;
              const row = keyRows.get(keyId);
              if (!row || row.owner_hash !== ownerHash) return { meta: { changes: 0 } };
              keyRows.delete(keyId);
              return { meta: { changes: 1 } };
            }
            if (normalized.startsWith("UPDATE contributor_gemini_keys SET last_activity_at = ?, lease_until = ?, paused_by_owner = ?")) {
              const [lastActivityAt, leaseUntil, pausedByOwner, updatedAt, keyId, ownerHash] = params;
              const row = keyRows.get(keyId);
              if (!row || row.owner_hash !== ownerHash || row.revoked_at !== null) return { meta: { changes: 0 } };
              row.last_activity_at = lastActivityAt;
              row.lease_until = leaseUntil;
              row.paused_by_owner = pausedByOwner;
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
}

const env = {
  DB: makeMockDb(),
  GEMINI_KEY_ENCRYPTION_SECRET: "test-encryption-secret-for-contributor-pool-32bytes",
  GEMINI_SHARED_MODEL: "gemini-2.0-flash"
};

const ownerTokenA = "owner_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ownerTokenB = "owner_token_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// 2a. Reject invalid provider keys & SSRF baseUrls
const badPrefixRes = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({ provider: "gemini", apiKey: "sk-ant-notageminikey1234567890", consent: true, mode: "contributor" })
}), env);
assert.equal(badPrefixRes.status, 400);

for (const badUrl of [
  "http://api.example.com/v1",
  "https://localhost/v1",
  "https://127.0.0.1/v1",
  "https://10.0.0.5/v1",
  "https://192.168.1.10/v1",
  "https://169.254.169.254/latest",
  "https://172.16.0.1/v1",
  "https://[::1]/v1",
  "https://:@api.example.com/v1",
  "https://user@api.example.com/v1",
  "https://api.example.com:8443/v1",
  "https://api.example.com:22/v1"
]) {
  const ssrfRes = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
    body: JSON.stringify({
      provider: "openai_compatible",
      apiKey: "compat_secret_123456",
      baseUrl: badUrl,
      modelHint: "llama-3.3-70b",
      consent: true,
      mode: "private"
    })
  }), env);
  assert.equal(ssrfRes.status, 400, `SSRF URL must be rejected: ${badUrl}`);
}

// 2b. Register Anthropic key (contributor), OpenAI key (contributor), and OpenAI-Compatible key (private)
const anthropicReg = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({
    provider: "anthropic",
    apiKey: "sk-ant-validkeyvalue_123456789012345",
    consent: true,
    mode: "contributor"
  })
}), env);
assert.equal(anthropicReg.status, 201);
const anthropicRegJson = await anthropicReg.json();
assert.equal(anthropicRegJson.provider, "anthropic");
assert.equal(anthropicRegJson.inactivityMinutes, 30);
assert.ok(!JSON.stringify(anthropicRegJson).includes("sk-ant-"));
const anthropicKeyId = anthropicRegJson.keyId;
assert.notEqual(keyRows.get(anthropicKeyId).encrypted_key, "sk-ant-validkeyvalue_123456789012345");

const openaiReg = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenB },
  body: JSON.stringify({
    provider: "openai",
    apiKey: "sk-proj-validopenaikey_123456789012345",
    consent: true,
    mode: "contributor"
  })
}), env);
assert.equal(openaiReg.status, 201);
const openaiKeyId = (await openaiReg.json()).keyId;

const compatReg = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({
    provider: "openai_compatible",
    apiKey: "compat_secret_987654321",
    baseUrl: "https://api.groq.com/openai/v1/",
    modelHint: "llama-3.3-70b-versatile",
    consent: true,
    mode: "private"
  })
}), env);
assert.equal(compatReg.status, 201);
const compatKeyId = (await compatReg.json()).keyId;

// 2c. 30-minute inactivity enforcement: freshly registered or 29m-old key MUST NOT enter community pool
const freshAiRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-fresh-check-0001" },
  body: JSON.stringify({ prompt: "What is 2+2?" })
}), env);
assert.equal(freshAiRes.status, 503, "Active keys under 30m idle must not be borrowed");

keyRows.get(anthropicKeyId).last_activity_at = new Date(Date.now() - 29 * 60 * 1000).toISOString();
const under30Res = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-under30-check-0002" },
  body: JSON.stringify({ prompt: "What is 2+2?", mode: "community" })
}), env);
assert.equal(under30Res.status, 503, "Keys idle for 29m must not enter community pool");

// 2d. 31m idle Anthropic key enters community pool; verify in_flight_count increments during call and releases in finally
keyRows.get(anthropicKeyId).last_activity_at = new Date(Date.now() - 31 * 60 * 1000).toISOString();
let observedInFlightDuringFetch = -1;
upstreamResponder = async (reqInfo) => {
  observedInFlightDuringFetch = keyRows.get(anthropicKeyId).in_flight_count;
  assert.equal(reqInfo.url, "https://api.anthropic.com/v1/messages");
  assert.equal(reqInfo.headers["x-api-key"], "sk-ant-validkeyvalue_123456789012345");
  return new Response(JSON.stringify({ content: [{ type: "text", text: "4" }] }), { status: 200 });
};
const idle31Res = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-idle31-check-0003" },
  body: JSON.stringify({ prompt: "What is 2+2?" })
}), env);
assert.equal(idle31Res.status, 200);
const idle31Json = await idle31Res.json();
assert.deepEqual(idle31Json, {
  success: true,
  text: "4",
  provider: "anthropic",
  modelUsed: "claude-3-5-haiku-latest"
});
assert.equal(observedInFlightDuringFetch, 1, "in_flight_count must be reserved during upstream call");
assert.equal(keyRows.get(anthropicKeyId).in_flight_count, 0, "in_flight_count must be released after call");

// 2e. Per-installation burst limit (1 req / 60s) rejects immediate second request
const burstRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-idle31-check-0003" },
  body: JSON.stringify({ prompt: "Burst check" })
}), env);
assert.equal(burstRes.status, 429);

// 2f. Immediate exclusion on POST /keys/activity (paused: true and normal ping)
const pauseRes = await relayWorker.fetch(new Request("https://relay.example/keys/activity", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({ keyId: anthropicKeyId, paused: true })
}), env);
assert.equal(pauseRes.status, 200);
assert.equal(keyRows.get(anthropicKeyId).paused_by_owner, 1);

// Reset last_activity_at old again, verify paused_by_owner = 1 still blocks borrowing
keyRows.get(anthropicKeyId).last_activity_at = new Date(Date.now() - 45 * 60 * 1000).toISOString();
const pausedBorrowRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-paused-check-0004" },
  body: JSON.stringify({ prompt: "Paused check" })
}), env);
assert.equal(pausedBorrowRes.status, 503);

// Unpause, backdate 45m, then trigger normal owner activity ping -> immediately excludes
await relayWorker.fetch(new Request("https://relay.example/keys/activity", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({ keyId: anthropicKeyId, paused: false })
}), env);
keyRows.get(anthropicKeyId).last_activity_at = new Date(Date.now() - 45 * 60 * 1000).toISOString();
await relayWorker.fetch(new Request("https://relay.example/keys/activity", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({ keyId: anthropicKeyId })
}), env);
const resumedOwnerRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-resumed-check-0005" },
  body: JSON.stringify({ prompt: "Owner active check" })
}), env);
assert.equal(resumedOwnerRes.status, 503);

// 2g. Owner mode (private openai_compatible) works even if idle > 30m and updates last_activity_at
keyRows.get(compatKeyId).last_activity_at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
upstreamResponder = async (reqInfo) => {
  assert.equal(reqInfo.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(reqInfo.headers.Authorization, "Bearer compat_secret_987654321");
  assert.equal(reqInfo.body.model, "llama-3.3-70b-versatile");
  return new Response(JSON.stringify({ choices: [{ message: { content: "Paris" } }] }), { status: 200 });
};
const privateCompatRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerTokenA },
  body: JSON.stringify({ prompt: "Capital of France?", mode: "private", keyId: compatKeyId })
}), env);
assert.equal(privateCompatRes.status, 200);
assert.deepEqual(await privateCompatRes.json(), {
  success: true,
  text: "Paris",
  provider: "openai_compatible",
  modelUsed: "llama-3.3-70b-versatile"
});
assert.ok(Date.now() - Date.parse(keyRows.get(compatKeyId).last_activity_at) < 5000);

// 2h. Unified fallback: GEMINI_SHARED_KEY_1 hits 429 -> Anthropic contributor hits 429 (persists cooldown_until)
//     -> OpenAI contributor succeeds!
const fallbackEnv = {
  ...env,
  GEMINI_SHARED_KEY_1: "AIzaSharedPoolFallbackTestKey1234567"
};
keyRows.get(anthropicKeyId).last_activity_at = new Date(Date.now() - 40 * 60 * 1000).toISOString();
keyRows.get(openaiKeyId).last_activity_at = new Date(Date.now() - 35 * 60 * 1000).toISOString();
keyRows.get(openaiKeyId).daily_community_count = keyRows.get(anthropicKeyId).daily_community_count;
upstreamCalls.length = 0;
upstreamResponder = async (reqInfo) => {
  if (reqInfo.url.includes("generativelanguage.googleapis.com")) {
    return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
  }
  if (reqInfo.url.includes("api.anthropic.com")) {
    return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
  }
  if (reqInfo.url.includes("api.openai.com")) {
    return new Response(JSON.stringify({ choices: [{ message: { content: "HTTP 200" } }] }), { status: 200 });
  }
  return new Response("unexpected", { status: 500 });
};
const fallbackRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-fallback-check-0006" },
  body: JSON.stringify({ prompt: "Fallback test" })
}), fallbackEnv);
assert.equal(fallbackRes.status, 200);
assert.deepEqual(await fallbackRes.json(), {
  success: true,
  text: "HTTP 200",
  provider: "openai",
  modelUsed: "gpt-4o-mini"
});
assert.ok(keyRows.get(anthropicKeyId).cooldown_until, "429 must persist cooldown_until in D1");
assert.equal(keyRows.get(anthropicKeyId).in_flight_count, 0, "in_flight_count must release after 429");
assert.equal(keyRows.get(openaiKeyId).in_flight_count, 0, "in_flight_count must release after success");

// 2i. 401 auth failure auto-revokes and sets long cooldown_until in D1
keyRows.get(openaiKeyId).cooldown_until = null;
upstreamResponder = async (reqInfo) => {
  if (reqInfo.url.includes("api.openai.com")) {
    return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 });
  }
  return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
};
const authFailRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "install-authfail-check-0007" },
  body: JSON.stringify({ prompt: "Dead key test" })
}), env);
assert.equal(authFailRes.status, 503);
assert.ok(keyRows.get(openaiKeyId).revoked_at, "401 must auto-revoke dead key in D1");
assert.ok(Date.parse(keyRows.get(openaiKeyId).cooldown_until) > Date.now() + 60 * 60 * 1000, "401 must set long cooldown_until");
assert.equal(keyRows.get(openaiKeyId).in_flight_count, 0, "in_flight_count must release in finally on 401");

// 2j. Missing X-AMAES-Installation is rejected with 400 on community POST /ai
const missingInstallRes = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: "Missing header" })
}), env);
assert.equal(missingInstallRes.status, 400);

console.log("Contributor sharing invariants passed");
