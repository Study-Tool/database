import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const workerSource = fs.readFileSync(fileURLToPath(new URL("./worker.js", import.meta.url)), "utf8")
  .replace("export default {", "globalThis.worker = {");

const keyRows = new Map();
const ownerUsageRows = new Map();
let fakeNow = 1_780_000_000_000;

class MockDate extends Date {
  constructor(...args) {
    if (args.length === 0) super(fakeNow);
    else super(...args);
  }
  static now() { return fakeNow; }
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
  fetch: async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: "ok" }] } }]
  }), { status: 200 })
});
vm.runInContext(workerSource, context, { filename: "worker.js" });
const relayWorker = context.worker;

const env = {
  GEMINI_KEY_ENCRYPTION_SECRET: "regression-secret-32bytes-min-length",
  DB: {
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
              if (!idleOk || row.in_flight_count >= maxInFlight ||
                  (!allowMinute && row.key_window_count >= maxRpm) ||
                  (!allowDaily && row.daily_community_count >= keyDailyLimit)) {
                return { meta: { changes: 0 } };
              }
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
            if (normalized.startsWith("SELECT window_started_at")) {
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
              return {
                results: Array.from(keyRows.values())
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
                  .map(r => ({ ...r }))
              };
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
  }
};

const ownerToken = "owner_daily_window_token_0000000000000000";
const regRes = await relayWorker.fetch(new Request("https://relay.example/keys/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Owner-Token": ownerToken },
  body: JSON.stringify({ provider: "gemini", apiKey: "AIzaDailyWindowTestKey12345678901", consent: true, mode: "community" })
}), env);
assert.equal(regRes.status, 201);
const { keyId } = await regRes.json();

// Advance 31m so key enters community pool; make 1st community request at T0
fakeNow += 31 * 60 * 1000;
const tWindowStart = fakeNow;
const firstWindowIso = new Date(tWindowStart).toISOString();

const r1 = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "daily-reg-install-001" },
  body: JSON.stringify({ prompt: "Request 1" })
}), env);
assert.equal(r1.status, 200);
assert.equal(keyRows.get(keyId).daily_window_started_at, firstWindowIso);
assert.equal(keyRows.get(keyId).daily_community_count, 1);

// Advance 23 hours and make remaining 9 requests of the 10-request daily limit
fakeNow += 23 * 60 * 60 * 1000;
for (let i = 2; i <= 10; i += 1) {
  fakeNow += 61_000;
  const res = await relayWorker.fetch(new Request("https://relay.example/ai", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-AMAES-Installation": `daily-reg-install-00${i}` },
    body: JSON.stringify({ prompt: `Request ${i}` })
  }), env);
  assert.equal(res.status, 200);
}

// Regression check: daily_window_started_at must NOT slide forward during the same 24h window
assert.equal(
  keyRows.get(keyId).daily_window_started_at,
  firstWindowIso,
  "daily_window_started_at must not slide forward on subsequent requests before 24h reset"
);

// At T0 + 24h10m (>24h after Request 1), the 24h daily quota must reset and allow Request 11
fakeNow = tWindowStart + 24 * 60 * 60 * 1000 + 10 * 60 * 1000;
const r11 = await relayWorker.fetch(new Request("https://relay.example/ai", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-AMAES-Installation": "daily-reg-install-011" },
  body: JSON.stringify({ prompt: "Request 11 after 24h" })
}), env);
assert.equal(r11.status, 200, "Daily community quota must reset 24h after daily_window_started_at");
assert.equal(keyRows.get(keyId).daily_community_count, 1);

console.log("Contributor daily window regression test passed");
