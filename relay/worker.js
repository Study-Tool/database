/**
 * AMAES Toolkit - Cloudflare Worker Community Relay
 *
 * Receives anonymous background answer payloads, anomaly reports, and bug reports,
 * validates against spam, and stores records in Cloudflare D1.
 * A scheduled GitHub Actions workflow pulls daily snapshots via GET /v1/export.
 *
 * Requirements in Cloudflare Worker Settings:
 * - D1 Binding: DB
 * - Environment Variable (Secret): EXPORT_SECRET (shared secret for daily GitHub Actions export)
 * - Optional Environment Variables: PUBLIC_HOMEPAGE_URL, PUBLIC_SUPPORT_URL, PUBLIC_REPO_URL,
 *   PUBLIC_DATABASE_URL, PUBLIC_MIRROR_URL, PUBLIC_EXTENSION_URL, PUBLIC_DATABASE_RAW_URL
 */

const LATEST_VERSION = "0.1.3";

function getLatestVersion(env) {
  return env.LATEST_CLIENT_VERSION || LATEST_VERSION;
}

function getPublicLinks(env) {
  const homepage = env.PUBLIC_HOMEPAGE_URL || "https://study-tool-amaes.pages.dev/";
  const base = homepage.replace(/\/+$/, "");
  return {
    homepage,
    support: env.PUBLIC_SUPPORT_URL || "https://github.com/Study-Tool/amaes/issues",
    repo: env.PUBLIC_REPO_URL || "https://github.com/Study-Tool/amaes",
    database: env.PUBLIC_DATABASE_URL || "https://github.com/Study-Tool/database",
    mirror: env.PUBLIC_MIRROR_URL || "",
    extension: env.PUBLIC_EXTENSION_URL || `${base}/#install-step`,
    logo: env.PUBLIC_LOGO_URL || `${base}/assets/amaes-toolkit-logo.png`,
  };
}

function getUpdateUrl(env) {
  return env.PUBLIC_UPDATE_URL || getPublicLinks(env).extension;
}
const SHARED_POOL_WINDOW_MS = 60_000;
const SHARED_POOL_MAX_REQUESTS_PER_INSTALLATION = 1;
const SHARED_POOL_MAX_REQUESTS_GLOBAL = 20;
const SHARED_POOL_KEY_COOLDOWN_MS = 30_000;
const CONTRIBUTOR_INACTIVITY_MS = 30 * 60 * 1000;
const CONTRIBUTOR_LEASE_MS = CONTRIBUTOR_INACTIVITY_MS;
const CONTRIBUTOR_WINDOW_MS = 60 * 1000;
const CONTRIBUTOR_DAY_MS = 24 * 60 * 60 * 1000;
const CONTRIBUTOR_MAX_REQUESTS_PER_KEY = 5;
const CONTRIBUTOR_MAX_REQUESTS_PER_OWNER = 10;
const CONTRIBUTOR_OWNER_DAILY_LIMIT = 100;
const CONTRIBUTOR_KEY_DAILY_LIMIT = 20;
const COMMUNITY_KEY_DAILY_LIMIT = 10;
const CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY = 1;
const CONTRIBUTOR_MAX_PROMPT_LENGTH = 12_000;
const CONTRIBUTOR_AUTH_FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const CONTRIBUTOR_COMMUNITY_MAX_CANDIDATES = 3;
const SUPPORTED_AI_PROVIDERS = new Set(["gemini", "anthropic", "openai", "openai_compatible"]);
const ACCOUNT_TRANSFER_MAX_BODY_BYTES = 90 * 1024;
const sharedPoolState = {
  windowStartedAt: 0,
  globalRequests: 0,
  installationRequests: new Map(),
  keyCooldowns: new Map()
};

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

async function readBoundedJson(request, maxBytes) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > maxBytes) return { tooLarge: true };
  if (!request.body) return { payload: null };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { payload: JSON.parse(new TextDecoder().decode(body)) };
  } catch (_) {
    return { invalidJson: true };
  }
}

async function handleAccountTransfer(request, env, corsHeaders, action) {
  if (!env.DB) return jsonResponse({ error: "Secure transfer is not configured" }, 503, corsHeaders);
  const parsed = await readBoundedJson(request, ACCOUNT_TRANSFER_MAX_BODY_BYTES);
  if (parsed.tooLarge) return jsonResponse({ error: "Transfer request is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid transfer request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  if (!/^[A-Za-z0-9_-]{43}$/.test(payload.lookupHash || "")) {
    return jsonResponse({ error: "Invalid transfer request" }, 400, corsHeaders);
  }
  if (action === "create") {
    if (Object.keys(payload).some(key => !["lookupHash", "iv", "ciphertext"].includes(key)) ||
        !/^[A-Za-z0-9_-]{16}$/.test(payload.iv || "") ||
        typeof payload.ciphertext !== "string" ||
        payload.ciphertext.length < 22 || payload.ciphertext.length > 87_403 ||
        !/^[A-Za-z0-9_-]+$/.test(payload.ciphertext)) {
      return jsonResponse({ error: "Invalid encrypted transfer data" }, 400, corsHeaders);
    }
  } else if (Object.keys(payload).some(key => key !== "lookupHash")) {
    return jsonResponse({ error: "Invalid transfer request" }, 400, corsHeaders);
  }

  const now = Date.now();
  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(installationId)) {
    return jsonResponse({ error: "A valid anonymous installation ID is required" }, 400, corsHeaders);
  }
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS account_transfers (
      lookup_hash TEXT PRIMARY KEY,
      iv TEXT NOT NULL,
      ciphertext TEXT NOT NULL
    )`).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS account_transfer_requests (
      installation_hash TEXT NOT NULL,
      action TEXT NOT NULL,
      requested_at INTEGER NOT NULL
    )`).run();
    await env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_account_transfer_requests_rate ON account_transfer_requests(installation_hash, action, requested_at)"
    ).run();
    await env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS idx_account_transfer_requests_expiry ON account_transfer_requests(requested_at)"
    ).run();
    const installationHash = await hashOwnerToken(installationId);
    const limit = action === "create" ? 3 : 10;
    const windowMs = action === "create" ? 60 * 60 * 1000 : 60 * 1000;
    await env.DB.prepare(
      "DELETE FROM account_transfer_requests WHERE requested_at < ?"
    ).bind(now - 24 * 60 * 60 * 1000).run();
    const recent = await env.DB.prepare(
      "SELECT COUNT(*) AS request_count FROM account_transfer_requests WHERE installation_hash = ? AND action = ? AND requested_at > ?"
    ).bind(installationHash, action, now - windowMs).first();
    if (Number(recent?.request_count || 0) >= limit) {
      return jsonResponse({ error: "Too many secure transfer requests. Try again later." }, 429, corsHeaders);
    }
    await env.DB.prepare(
      "INSERT INTO account_transfer_requests (installation_hash, action, requested_at) VALUES (?, ?, ?)"
    ).bind(installationHash, action, now).run();

    if (action === "create") {
      await env.DB.prepare(
        "INSERT INTO account_transfers (lookup_hash, iv, ciphertext) VALUES (?, ?, ?)"
      ).bind(payload.lookupHash, payload.iv, payload.ciphertext).run();
      return jsonResponse({ success: true }, 201, corsHeaders);
    }

    const consumed = await env.DB.prepare(
      `DELETE FROM account_transfers
       WHERE lookup_hash = ?
       RETURNING iv, ciphertext`
    ).bind(payload.lookupHash).first();
    if (!consumed) {
      return jsonResponse({ error: "Transfer is unavailable or has already been used" }, 404, corsHeaders);
    }
    return jsonResponse({ iv: consumed.iv, ciphertext: consumed.ciphertext }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Secure transfer request failed" }, 503, corsHeaders);
  }
}

async function resolveFeatureFlags(env) {
  const flags = {
    killSwitch: false,
    autoQuiz: true,
    aiSolver: true,
    autoMarker: true,
    cloudSync: true,
    highlighter: true
  };

  if (env.KILL_SWITCH === "true" || env.KILL_SWITCH === "1") {
    flags.killSwitch = true;
  }

  if (env.DISABLED_FEATURES) {
    try {
      const parsed = typeof env.DISABLED_FEATURES === 'string' && env.DISABLED_FEATURES.startsWith('{')
        ? JSON.parse(env.DISABLED_FEATURES)
        : env.DISABLED_FEATURES.split(',').map(s => s.trim());
      if (Array.isArray(parsed)) {
        parsed.forEach(feat => { if (flags[feat] !== undefined) flags[feat] = false; });
      } else if (typeof parsed === 'object' && parsed) {
        Object.assign(flags, parsed);
      }
    } catch (_) {}
  }

  if (env.DB) {
    try {
      const rows = await env.DB.prepare("SELECT key, value FROM feature_flags").all();
      if (rows && rows.results) {
        for (const r of rows.results) {
          const val = r.value === '1' || r.value === 'true';
          if (r.key === 'killSwitch') flags.killSwitch = val;
          else if (r.key) flags[r.key] = val;
        }
      }
    } catch (_) {}
  }

  return flags;
}

function sharedPoolKeys(env) {
  return [env.GEMINI_SHARED_KEY_1, env.GEMINI_SHARED_KEY_2, env.GEMINI_SHARED_KEY_3]
    .map(key => String(key || "").trim())
    .filter(Boolean);
}

function resetSharedPoolWindow(now) {
  if (now - sharedPoolState.windowStartedAt < SHARED_POOL_WINDOW_MS) return;
  sharedPoolState.windowStartedAt = now;
  sharedPoolState.globalRequests = 0;
  sharedPoolState.installationRequests.clear();
}

function reserveSharedPoolRequest(installationId, hasAnyCapacity) {
  const now = Date.now();
  resetSharedPoolWindow(now);
  if (!hasAnyCapacity || sharedPoolState.globalRequests >= SHARED_POOL_MAX_REQUESTS_GLOBAL) {
    return { ok: false, reason: "shared_capacity" };
  }
  const current = sharedPoolState.installationRequests.get(installationId) || 0;
  if (current >= SHARED_POOL_MAX_REQUESTS_PER_INSTALLATION) {
    return { ok: false, reason: "user_burst_limit" };
  }
  sharedPoolState.installationRequests.set(installationId, current + 1);
  sharedPoolState.globalRequests += 1;
  return { ok: true };
}

function chooseSharedPoolKey(keys) {
  const now = Date.now();
  return keys.find(key => (sharedPoolState.keyCooldowns.get(key) || 0) <= now) || null;
}

function quarantineSharedPoolKey(key) {
  sharedPoolState.keyCooldowns.set(key, Date.now() + SHARED_POOL_KEY_COOLDOWN_MS);
}

function contributorEncryptionSecret(env) {
  return String(env.GEMINI_KEY_ENCRYPTION_SECRET || env.CONTRIBUTOR_KEY_ENCRYPTION_SECRET || "").trim();
}

function contributorConfigAvailable(env) {
  return Boolean(env.DB && contributorEncryptionSecret(env));
}

function bytesToBase64(bytes) {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function encryptionKey(env) {
  const secret = new TextEncoder().encode(contributorEncryptionSecret(env));
  const digest = await crypto.subtle.digest("SHA-256", secret);
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptContributorKey(value, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await encryptionKey(env);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return { encryptedKey: bytesToBase64(new Uint8Array(ciphertext)), iv: bytesToBase64(iv) };
}

async function decryptContributorKey(row, env) {
  const key = await encryptionKey(env);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(row.iv) },
    key,
    base64ToBytes(row.encrypted_key)
  );
  return new TextDecoder().decode(plaintext);
}

async function hashOwnerToken(ownerToken) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ownerToken));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function contributorOwnerToken(request) {
  const token = request.headers.get("X-AMAES-Owner-Token") || "";
  return token.length >= 32 && token.length <= 256 ? token : "";
}

function contributorMode(value) {
  return ["contributor", "private", "community"].includes(value) ? value : "";
}

function normalizeAiProvider(value) {
  if (value === undefined || value === null || value === "") return "";
  const normalized = String(value).trim().toLowerCase();
  return SUPPORTED_AI_PROVIDERS.has(normalized) ? normalized : "";
}

function cleanModelHint(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return "";
  return /^[A-Za-z0-9._:/-]+$/.test(trimmed) ? trimmed : "";
}

function isPrivateOrReservedIpv4(hostname) {
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function validateSafeBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return "";
  }
  if (parsed.protocol !== "https:") return "";
  const authorityMatch = trimmed.match(/^https:\/\/([^/?#]+)/i);
  if (!authorityMatch || authorityMatch[1].includes("@")) return "";
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
  if (parsed.port && parsed.port !== "443") return "";
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return "";
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain")
  ) {
    return "";
  }
  if (host.includes(":") || host.startsWith("[") || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return "";
  }
  const labels = host.split(".");
  if (labels.every(part => /^(0x[0-9a-f]+|\d+)$/i.test(part))) {
    if (labels.some(part => /^0x/i.test(part) || (part.length > 1 && part.startsWith("0")))) {
      return "";
    }
  }
  if (isPrivateOrReservedIpv4(host)) return "";
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function validateProviderApiKey(provider, apiKey) {
  if (typeof apiKey !== "string") return false;
  const key = apiKey.trim();
  if (!key || key.length > 512) return false;
  if (provider === "gemini") return /^AIza[0-9A-Za-z_-]{20,}$/.test(key);
  if (provider === "anthropic") return /^sk-ant-[0-9A-Za-z_-]{20,}$/.test(key);
  if (provider === "openai") return !key.startsWith("sk-ant-") && /^sk-[0-9A-Za-z_-]{20,}$/.test(key);
  if (provider === "openai_compatible") return key.length >= 8 && !/\s/.test(key);
  return false;
}

function contributorAvailableToCommunity(row, now = Date.now()) {
  if (!row || row.revoked_at) return false;
  if (Number(row.paused_by_owner || 0) !== 0) return false;
  if (row.cooldown_until) {
    const cooldownMs = Date.parse(row.cooldown_until);
    if (Number.isFinite(cooldownMs) && cooldownMs > now) return false;
  }
  const lastActivity = Date.parse(row.last_activity_at || "");
  return Number.isFinite(lastActivity) && (now - lastActivity) >= CONTRIBUTOR_INACTIVITY_MS;
}

function contributorKeyQuarantined(keyId) {
  return (sharedPoolState.keyCooldowns.get(`contributor:${keyId}`) || 0) > Date.now();
}

async function registerContributorKey(request, env, corsHeaders) {
  if (!contributorConfigAvailable(env)) {
    return jsonResponse({ error: "Contributor key sharing is not configured" }, 503, corsHeaders);
  }
  const parsed = await readBoundedJson(request, 4_096);
  if (parsed.tooLarge) {
    return jsonResponse({ error: "Contributor registration request is too large" }, 413, corsHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  const provider = payload.provider === undefined || payload.provider === null || payload.provider === ""
    ? "gemini"
    : normalizeAiProvider(payload.provider);
  if (!provider) {
    return jsonResponse({ error: "Unsupported AI provider" }, 400, corsHeaders);
  }
  const rawApiKey = typeof payload.apiKey === "string"
    ? payload.apiKey.trim()
    : (typeof payload.geminiKey === "string" ? payload.geminiKey.trim() : "");
  const ownerToken = contributorOwnerToken(request);
  const mode = contributorMode(payload.mode);
  const rawModelHint = typeof payload.modelHint === "string" ? payload.modelHint.trim() : "";
  const modelHint = rawModelHint ? cleanModelHint(rawModelHint) : "";
  if (rawModelHint && !modelHint) {
    return jsonResponse({ error: "Invalid modelHint format" }, 400, corsHeaders);
  }
  let safeBaseUrl = null;
  if (provider === "openai_compatible") {
    safeBaseUrl = validateSafeBaseUrl(payload.baseUrl);
    if (!safeBaseUrl) {
      return jsonResponse({ error: "A valid public HTTPS baseUrl is required for openai_compatible providers" }, 400, corsHeaders);
    }
  }
  if (payload.consent !== true || !validateProviderApiKey(provider, rawApiKey) ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(ownerToken) || !mode) {
    return jsonResponse({ error: "Explicit consent, a valid provider API key, owner token, and mode are required" }, 400, corsHeaders);
  }
  try {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseUntil = new Date(nowMs + CONTRIBUTOR_INACTIVITY_MS).toISOString();
    const keyId = crypto.randomUUID();
    const ownerHash = await hashOwnerToken(ownerToken);
    const encrypted = await encryptContributorKey(rawApiKey, env);
    const storedModelHint = modelHint || (provider === "openai_compatible" ? (env.OPENAI_COMPATIBLE_DEFAULT_MODEL || "gpt-4o-mini") : null);
    await env.DB.prepare(
      `INSERT INTO contributor_gemini_keys
       (key_id, owner_hash, encrypted_key, iv, mode, provider, model_hint, base_url,
        paused_by_owner, cooldown_until, consented_at, created_at, updated_at,
        last_activity_at, lease_until, key_window_started_at, owner_window_started_at,
        daily_window_started_at, daily_community_count, in_flight_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`
    ).bind(
      keyId, ownerHash, encrypted.encryptedKey, encrypted.iv, mode, provider, storedModelHint, safeBaseUrl,
      now, now, now, now, leaseUntil, now, now, now
    ).run();
    return jsonResponse({
      success: true,
      keyId,
      mode,
      provider,
      inactivityMinutes: 30,
      leaseMinutes: 30
    }, 201, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Contributor key registration failed" }, 503, corsHeaders);
  }
}

async function updateContributorActivity(request, env, corsHeaders, action) {
  if (!contributorConfigAvailable(env)) {
    return jsonResponse({ error: "Contributor key sharing is not configured" }, 503, corsHeaders);
  }
  const parsed = await readBoundedJson(request, 2_048);
  if (parsed.tooLarge) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  const keyId = typeof payload.keyId === "string" ? payload.keyId.trim() : "";
  const ownerToken = contributorOwnerToken(request);
  if (!keyId || !/^[0-9a-f-]{36}$/i.test(keyId) || !/^[A-Za-z0-9_-]{32,256}$/.test(ownerToken)) {
    return jsonResponse({ error: "Valid key ID and owner token are required" }, 400, corsHeaders);
  }
  if (action === "activity" && payload.paused !== undefined && typeof payload.paused !== "boolean") {
    return jsonResponse({ error: "Invalid paused flag" }, 400, corsHeaders);
  }
  try {
    const ownerHash = await hashOwnerToken(ownerToken);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseUntil = new Date(nowMs + CONTRIBUTOR_INACTIVITY_MS).toISOString();
    let result;
    if (action === "revoke") {
      result = await env.DB.prepare(
        "UPDATE contributor_gemini_keys SET revoked_at = ?, updated_at = ? WHERE key_id = ? AND owner_hash = ? AND revoked_at IS NULL"
      ).bind(now, now, keyId, ownerHash).run();
    } else if (action === "delete") {
      result = await env.DB.prepare(
        "DELETE FROM contributor_gemini_keys WHERE key_id = ? AND owner_hash = ?"
      ).bind(keyId, ownerHash).run();
    } else if (typeof payload.paused === "boolean") {
      result = await env.DB.prepare(
        "UPDATE contributor_gemini_keys SET last_activity_at = ?, lease_until = ?, paused_by_owner = ?, updated_at = ? WHERE key_id = ? AND owner_hash = ? AND revoked_at IS NULL"
      ).bind(now, leaseUntil, payload.paused ? 1 : 0, now, keyId, ownerHash).run();
    } else {
      result = await env.DB.prepare(
        "UPDATE contributor_gemini_keys SET last_activity_at = ?, lease_until = ?, updated_at = ? WHERE key_id = ? AND owner_hash = ? AND revoked_at IS NULL"
      ).bind(now, leaseUntil, now, keyId, ownerHash).run();
    }
    if (!result.meta || result.meta.changes !== 1) return jsonResponse({ error: "Contributor key not found" }, 404, corsHeaders);
    return jsonResponse({ success: true }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Contributor key operation failed" }, 503, corsHeaders);
  }
}

async function markOwnerKeyActive(env, keyId, ownerHash) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseUntil = new Date(nowMs + CONTRIBUTOR_INACTIVITY_MS).toISOString();
  await env.DB.prepare(
    "UPDATE contributor_gemini_keys SET last_activity_at = ?, lease_until = ?, updated_at = ? WHERE key_id = ? AND owner_hash = ? AND revoked_at IS NULL"
  ).bind(nowIso, leaseUntil, nowIso, keyId, ownerHash).run();
}

async function persistContributorCooldown(env, keyId, status) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const isAuthFailure = status === 401 || status === 403;
  const cooldownMs = isAuthFailure ? CONTRIBUTOR_AUTH_FAILURE_COOLDOWN_MS : SHARED_POOL_KEY_COOLDOWN_MS;
  const cooldownUntil = new Date(nowMs + cooldownMs).toISOString();
  sharedPoolState.keyCooldowns.set(`contributor:${keyId}`, nowMs + cooldownMs);
  if (!env.DB) return;
  try {
    if (isAuthFailure) {
      await env.DB.prepare(
        "UPDATE contributor_gemini_keys SET cooldown_until = ?, revoked_at = COALESCE(revoked_at, ?), updated_at = ? WHERE key_id = ?"
      ).bind(cooldownUntil, nowIso, nowIso, keyId).run();
    } else {
      await env.DB.prepare(
        "UPDATE contributor_gemini_keys SET cooldown_until = ?, updated_at = ? WHERE key_id = ?"
      ).bind(cooldownUntil, nowIso, keyId).run();
    }
  } catch (_) {}
}

async function reserveContributorQuota(env, row, ownerHash, requestMode) {
  const now = Date.now();
  const window = new Date(now).toISOString();
  const cutoffIso = new Date(now - CONTRIBUTOR_INACTIVITY_MS).toISOString();
  const isCommunity = requestMode === "community";
  const keyWindowStart = Date.parse(row.key_window_started_at || "");
  const keyWindowReset = !Number.isFinite(keyWindowStart) || now - keyWindowStart >= CONTRIBUTOR_WINDOW_MS;
  const dayStart = Date.parse(row.daily_window_started_at || "");
  const keyDailyReset = Number(row.daily_community_count || 0) === 0 || !Number.isFinite(dayStart) || now - dayStart >= CONTRIBUTOR_DAY_MS;
  const keyDailyLimit = row.mode === "community" ? COMMUNITY_KEY_DAILY_LIMIT : CONTRIBUTOR_KEY_DAILY_LIMIT;
  const keyResult = await env.DB.prepare(
    `UPDATE contributor_gemini_keys
     SET in_flight_count = in_flight_count + 1,
         key_window_started_at = CASE WHEN ? THEN ? ELSE key_window_started_at END,
         key_window_count = CASE WHEN ? THEN 1 ELSE key_window_count + 1 END,
         daily_window_started_at = CASE WHEN ? THEN ? ELSE daily_window_started_at END,
         daily_community_count = CASE
           WHEN ? AND ? THEN 1
           WHEN ? THEN daily_community_count + 1
           ELSE daily_community_count
         END,
         updated_at = ?
     WHERE key_id = ? AND revoked_at IS NULL
       AND (? OR (COALESCE(paused_by_owner, 0) = 0 AND (cooldown_until IS NULL OR cooldown_until <= ?) AND last_activity_at <= ?))
       AND in_flight_count < ?
       AND (? OR key_window_count < ?)
       AND (? OR daily_community_count < ?)`
  ).bind(
    keyWindowReset, window, keyWindowReset,
    isCommunity && keyDailyReset, window,
    isCommunity, keyDailyReset, isCommunity,
    window,
    row.key_id,
    !isCommunity, window, cutoffIso,
    CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY,
    keyWindowReset, CONTRIBUTOR_MAX_REQUESTS_PER_KEY,
    !isCommunity || keyDailyReset, keyDailyLimit
  ).run();
  if (!keyResult.meta || keyResult.meta.changes !== 1) return false;

  if (requestMode === "community") return true;

  await env.DB.prepare(
    `INSERT INTO contributor_owner_usage(owner_hash, window_started_at, window_count, daily_window_started_at, daily_count)
     VALUES (?, ?, 1, ?, 1)
     ON CONFLICT(owner_hash) DO NOTHING`
  ).bind(ownerHash, window, window).run();
  const ownerRow = await env.DB.prepare(
    "SELECT window_started_at, window_count, daily_window_started_at, daily_count FROM contributor_owner_usage WHERE owner_hash = ?"
  ).bind(ownerHash).first();
  const ownerMinuteStart = Date.parse(ownerRow?.window_started_at || "");
  const ownerMinuteReset = !Number.isFinite(ownerMinuteStart) || now - ownerMinuteStart >= CONTRIBUTOR_WINDOW_MS;
  const ownerStart = Date.parse(ownerRow?.daily_window_started_at || "");
  const ownerReset = !Number.isFinite(ownerStart) || now - ownerStart >= CONTRIBUTOR_DAY_MS;
  const ownerResult = await env.DB.prepare(
    `UPDATE contributor_owner_usage
     SET window_started_at = CASE WHEN ? THEN ? ELSE window_started_at END,
         window_count = CASE WHEN ? THEN 1 ELSE window_count + 1 END,
         daily_window_started_at = CASE WHEN ? THEN ? ELSE daily_window_started_at END,
         daily_count = CASE WHEN ? THEN 1 ELSE daily_count + 1 END
     WHERE owner_hash = ?
       AND (? OR window_count < ?)
       AND (? OR daily_count < ?)`
  ).bind(
    ownerMinuteReset, window, ownerMinuteReset,
    ownerReset, window, ownerReset,
    ownerHash,
    ownerMinuteReset, CONTRIBUTOR_MAX_REQUESTS_PER_OWNER,
    ownerReset, CONTRIBUTOR_OWNER_DAILY_LIMIT
  ).run();
  if (!ownerResult.meta || ownerResult.meta.changes !== 1) {
    await releaseContributorReservation(env, row.key_id);
    return false;
  }
  return true;
}

async function releaseContributorReservation(env, keyId) {
  await env.DB.prepare(
    "UPDATE contributor_gemini_keys SET in_flight_count = CASE WHEN in_flight_count > 0 THEN in_flight_count - 1 ELSE 0 END, updated_at = ? WHERE key_id = ?"
  ).bind(new Date().toISOString(), keyId).run();
}

async function callProviderInference({ provider, apiKey, modelHint, baseUrl, prompt, maxOutputTokens, env, signal }) {
  const activeProvider = normalizeAiProvider(provider || "gemini") || "gemini";
  const hint = cleanModelHint(modelHint);
  let modelUsed = "";
  let endpoint = "";
  let headers = { "Content-Type": "application/json" };
  let requestBody = null;

  if (activeProvider === "gemini") {
    modelUsed = hint || env.GEMINI_SHARED_MODEL || "gemini-2.0-flash";
    endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelUsed)}:generateContent`;
    headers["x-goog-api-key"] = apiKey;
    requestBody = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens }
    };
  } else if (activeProvider === "anthropic") {
    modelUsed = hint || "claude-3-5-haiku-latest";
    endpoint = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    requestBody = {
      model: modelUsed,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: prompt }]
    };
  } else if (activeProvider === "openai") {
    modelUsed = hint || "gpt-4o-mini";
    endpoint = "https://api.openai.com/v1/chat/completions";
    headers["Authorization"] = `Bearer ${apiKey}`;
    requestBody = {
      model: modelUsed,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: prompt }]
    };
  } else if (activeProvider === "openai_compatible") {
    const safeBaseUrl = validateSafeBaseUrl(baseUrl);
    if (!safeBaseUrl) {
      return { ok: false, status: 400, provider: activeProvider, modelUsed: "" };
    }
    modelUsed = hint || env.OPENAI_COMPATIBLE_DEFAULT_MODEL || "gpt-4o-mini";
    endpoint = `${safeBaseUrl}/chat/completions`;
    headers["Authorization"] = `Bearer ${apiKey}`;
    requestBody = {
      model: modelUsed,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: prompt }]
    };
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
    signal
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    return { ok: false, status: response.status, provider: activeProvider, modelUsed };
  }
  let text = "";
  if (activeProvider === "gemini") {
    text = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
  } else if (activeProvider === "anthropic") {
    text = Array.isArray(data?.content)
      ? data.content.filter(block => block && block.type === "text" && block.text).map(block => block.text).join("\n").trim()
      : "";
  } else {
    text = String(data?.choices?.[0]?.message?.content || "").trim();
  }
  if (!text) {
    return { ok: false, status: 503, provider: activeProvider, modelUsed };
  }
  return { ok: true, status: 200, text, provider: activeProvider, modelUsed };
}

async function handleOwnerContributorAiRequest(request, env, corsHeaders, { prompt, mode, keyId, maxOutputTokens }) {
  if (!contributorConfigAvailable(env)) {
    return jsonResponse({ error: "Contributor key sharing is not configured" }, 503, corsHeaders);
  }
  const ownerToken = contributorOwnerToken(request);
  const ownerHash = ownerToken ? await hashOwnerToken(ownerToken) : "";
  if (!keyId || !ownerHash) {
    return jsonResponse({ error: "Owner authentication is required for this mode" }, 401, corsHeaders);
  }
  try {
    const row = await env.DB.prepare(
      "SELECT * FROM contributor_gemini_keys WHERE key_id = ? AND owner_hash = ? AND revoked_at IS NULL"
    ).bind(keyId, ownerHash).first();
    if (!row) {
      return jsonResponse({ error: "No active contributor capacity is available", retryable: true }, 503, corsHeaders);
    }
    if (mode === "private" && row.mode !== "private") {
      return jsonResponse({ error: "Private key mode is unavailable for this key" }, 403, corsHeaders);
    }
    if (mode === "contributor" && row.mode !== "contributor") {
      return jsonResponse({ error: "Contributor mode is unavailable for this key" }, 403, corsHeaders);
    }
    await markOwnerKeyActive(env, row.key_id, row.owner_hash);
    if (!await reserveContributorQuota(env, row, row.owner_hash, mode)) {
      return jsonResponse({ error: "Contributor AI quota is temporarily unavailable", retryable: true }, 429, corsHeaders);
    }
    try {
      const apiKey = await decryptContributorKey(row, env);
      const provider = normalizeAiProvider(row.provider || "gemini") || "gemini";
      const result = await callProviderInference({
        provider,
        apiKey,
        modelHint: row.model_hint,
        baseUrl: row.base_url,
        prompt,
        maxOutputTokens,
        env,
        signal: request.signal
      });
      if (!result.ok) {
        if (!request.signal?.aborted) {
          await persistContributorCooldown(env, row.key_id, result.status || 503);
        }
        return jsonResponse(
          { error: "Contributor AI provider is temporarily unavailable", retryable: true },
          result.status === 429 ? 429 : 503,
          corsHeaders
        );
      }
      return jsonResponse({
        success: true,
        text: result.text,
        provider: result.provider,
        modelUsed: result.modelUsed
      }, 200, corsHeaders);
    } catch (_) {
      if (!request.signal?.aborted) {
        await persistContributorCooldown(env, row.key_id, 503);
      }
      return jsonResponse({ error: "Contributor AI provider is temporarily unavailable", retryable: true }, 503, corsHeaders);
    } finally {
      await releaseContributorReservation(env, row.key_id);
    }
  } catch (_) {
    return jsonResponse({ error: "Contributor AI provider is temporarily unavailable", retryable: true }, 503, corsHeaders);
  }
}

async function handleAiRequest(request, env, corsHeaders) {
  const parsed = await readBoundedJson(request, 16_384);
  if (parsed.tooLarge) {
    return jsonResponse({ error: "Shared AI request is too large" }, 413, corsHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
  const maxOutputTokens = Number.isInteger(payload.maxOutputTokens)
    ? Math.min(512, Math.max(1, payload.maxOutputTokens))
    : 64;
  if (!prompt || prompt.length > CONTRIBUTOR_MAX_PROMPT_LENGTH) {
    return jsonResponse({ error: "Invalid shared AI request" }, 400, corsHeaders);
  }

  let requestedMode = "";
  if (payload.mode !== undefined && payload.mode !== null && payload.mode !== "") {
    requestedMode = contributorMode(payload.mode);
    if (!requestedMode) {
      return jsonResponse({ error: "Invalid AI mode" }, 400, corsHeaders);
    }
  }
  let requestedProvider = "";
  if (payload.provider !== undefined && payload.provider !== null && payload.provider !== "") {
    requestedProvider = normalizeAiProvider(payload.provider);
    if (!requestedProvider) {
      return jsonResponse({ error: "Unsupported AI provider" }, 400, corsHeaders);
    }
  }

  const keyId = typeof payload.keyId === "string" ? payload.keyId.trim() : "";
  if (requestedMode === "private" || requestedMode === "contributor") {
    return handleOwnerContributorAiRequest(request, env, corsHeaders, {
      prompt,
      mode: requestedMode,
      keyId,
      maxOutputTokens
    });
  }

  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!installationId || installationId.length > 128) {
    return jsonResponse({ error: "Invalid shared AI request" }, 400, corsHeaders);
  }

  const sharedKeys = sharedPoolKeys(env);
  const hasContributorPool = contributorConfigAvailable(env);
  if (sharedKeys.length === 0 && !hasContributorPool) {
    return jsonResponse({
      error: "Shared AI help is not currently configured",
      retryable: true
    }, 503, corsHeaders);
  }

  const reservation = reserveSharedPoolRequest(installationId, true);
  if (!reservation.ok) {
    return jsonResponse({
      error: "Shared AI capacity is temporarily unavailable",
      reason: reservation.reason,
      retryable: true
    }, 429, corsHeaders);
  }

  if ((!requestedProvider || requestedProvider === "gemini") && sharedKeys.length > 0) {
    const triedShared = new Set();
    while (triedShared.size < sharedKeys.length) {
      const key = chooseSharedPoolKey(sharedKeys.filter(k => !triedShared.has(k)));
      if (!key) break;
      triedShared.add(key);
      try {
        const result = await callProviderInference({
          provider: "gemini",
          apiKey: key,
          modelHint: "",
          baseUrl: "",
          prompt,
          maxOutputTokens,
          env,
          signal: request.signal
        });
        if (result.ok) {
          return jsonResponse({
            success: true,
            text: result.text,
            provider: "gemini",
            modelUsed: result.modelUsed
          }, 200, corsHeaders);
        }
        if (result.status === 401 || result.status === 403 || result.status === 429 || result.status >= 500) {
          quarantineSharedPoolKey(key);
        }
      } catch (_) {
        if (request.signal?.aborted) {
          return jsonResponse({ error: "Request cancelled", retryable: false }, 499, corsHeaders);
        }
        quarantineSharedPoolKey(key);
      }
    }
  }

  if (!hasContributorPool) {
    return jsonResponse({ error: "No active contributor capacity is available", retryable: true }, 503, corsHeaders);
  }

  try {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - CONTRIBUTOR_INACTIVITY_MS).toISOString();
    const query = requestedProvider
      ? `SELECT * FROM contributor_gemini_keys
         WHERE mode IN ('contributor', 'community') AND revoked_at IS NULL
           AND COALESCE(paused_by_owner, 0) = 0
           AND (cooldown_until IS NULL OR cooldown_until <= ?)
           AND last_activity_at <= ?
           AND in_flight_count < ?
           AND COALESCE(provider, 'gemini') = ?
         ORDER BY in_flight_count ASC, last_activity_at ASC LIMIT 20`
      : `SELECT * FROM contributor_gemini_keys
         WHERE mode IN ('contributor', 'community') AND revoked_at IS NULL
           AND COALESCE(paused_by_owner, 0) = 0
           AND (cooldown_until IS NULL OR cooldown_until <= ?)
           AND last_activity_at <= ?
           AND in_flight_count < ?
         ORDER BY in_flight_count ASC, last_activity_at ASC LIMIT 20`;
    const stmt = env.DB.prepare(query);
    const candidatesRes = requestedProvider
      ? await stmt.bind(nowIso, cutoffIso, CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY, requestedProvider).all()
      : await stmt.bind(nowIso, cutoffIso, CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY).all();
    const eligible = (candidatesRes?.results || []).filter(
      candidate => !contributorKeyQuarantined(candidate.key_id) && contributorAvailableToCommunity(candidate, nowMs)
    );

    let attempts = 0;
    for (const candidate of eligible) {
      if (attempts >= CONTRIBUTOR_COMMUNITY_MAX_CANDIDATES) break;
      const reserved = await reserveContributorQuota(env, candidate, candidate.owner_hash, "community");
      if (!reserved) continue;
      attempts += 1;
      try {
        const apiKey = await decryptContributorKey(candidate, env);
        const provider = normalizeAiProvider(candidate.provider || "gemini") || "gemini";
        const result = await callProviderInference({
          provider,
          apiKey,
          modelHint: candidate.model_hint,
          baseUrl: candidate.base_url,
          prompt,
          maxOutputTokens,
          env,
          signal: request.signal
        });
        if (result.ok) {
          return jsonResponse({
            success: true,
            text: result.text,
            provider: result.provider,
            modelUsed: result.modelUsed
          }, 200, corsHeaders);
        }
        if (!request.signal?.aborted) {
          await persistContributorCooldown(env, candidate.key_id, result.status || 503);
        }
      } catch (_) {
        if (request.signal?.aborted) {
          return jsonResponse({ error: "Request cancelled", retryable: false }, 499, corsHeaders);
        }
        await persistContributorCooldown(env, candidate.key_id, 503);
      } finally {
        await releaseContributorReservation(env, candidate.key_id);
      }
    }
    return jsonResponse({ error: "No active contributor capacity is available", retryable: true }, 503, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "No active contributor capacity is available", retryable: true }, 503, corsHeaders);
  }
}

async function handleJevProxyRequest(request, env, corsHeaders) {
  let payload;
  try {
    payload = await request.json();
  } catch (_) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }

  const typesafeKey = (env.TYPESAFE_API_KEY || "").trim();
  if (typesafeKey) {
    try {
      const response = await fetch("https://api.typesafe.ai/v1/systemone", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${typesafeKey}`
        },
        body: JSON.stringify(payload),
        signal: request.signal
      });
      const data = await response.json().catch(() => ({}));
      return jsonResponse(data, response.status, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: "Jev provider unavailable", details: err ? err.message : "" }, 503, corsHeaders);
    }
  }

  if (env.AI && typeof env.AI.run === "function") {
    try {
      const aiResult = await env.AI.run("typesafe/jev", payload);
      return jsonResponse(aiResult, 200, corsHeaders);
    } catch (err) {
      return jsonResponse({ error: "Workers AI Jev failure", details: err ? err.message : "" }, 503, corsHeaders);
    }
  }

  return jsonResponse({
    error: "Server-side Jev key not configured. Set TYPESAFE_API_KEY in worker secrets or provide it in client settings."
  }, 501, corsHeaders);
}

function parseVersion(value) {
  const match = String(value || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)$/);
  return match ? match.slice(1).map(Number) : null;
}

function isSupportedVersion(version, minimum) {
  const actual = parseVersion(version);
  const required = parseVersion(minimum);
  if (!actual || !required) return false;
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] !== required[i]) return actual[i] > required[i];
  }
  return true;
}

const seenSignatures = new Set();

async function handleUnknownQuestionTelemetry(request, env, corsHeaders) {
  try {
    const payload = await request.json().catch(() => ({}));

    const signature = String(payload.signature || 'unknown').slice(0, 120);
    const subjectCode = String(payload.subjectCode || 'GENERAL').toUpperCase();
    const snippet = String(payload.snippet || 'No text snippet').slice(0, 200);
    const classes = Array.isArray(payload.classes) ? payload.classes.join(' ') : (payload.classes || '');
    const inputsSummary = Array.isArray(payload.inputsSummary) ? payload.inputsSummary.join(', ') : (payload.inputsSummary || '');
    const htmlSample = String(payload.htmlSample || '').slice(0, 800);

    // Fast in-memory deduplication across concurrent requests
    if (seenSignatures.has(signature)) {
      return new Response(JSON.stringify({ success: true, duplicate: true, message: 'Already recorded in memory' }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Persistent D1 database deduplication
    if (env.DB) {
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS reported_unknown_signatures (
          signature TEXT PRIMARY KEY,
          subject_code TEXT,
          reported_at TEXT
        )`).run();
        const existing = await env.DB.prepare(`SELECT signature FROM reported_unknown_signatures WHERE signature = ?`).bind(signature).first();
        if (existing) {
          seenSignatures.add(signature);
          return new Response(JSON.stringify({ success: true, duplicate: true, message: 'Signature already reported to maintainer' }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
      } catch (_) {
        // D1 deduplication is best-effort
      }
    }

    seenSignatures.add(signature);
    return new Response(JSON.stringify({ success: true, mode: 'local_ack', message: 'Telemetry received' }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });

    const title = `New Question Format Detected — ${subjectCode} — ${signature.slice(0, 50)}`;
    const body = [
      `## Unknown / New Question Format Detected`,
      ``,
      `A user encountered an unhandled question structure in course **${subjectCode}**.`,
      `The toolkit skipped processing this question cleanly without interrupting the quiz.`,
      ``,
      `### Question Metadata`,
      `| Property | Value |`,
      `| :--- | :--- |`,
      `| **Subject Code** | \`${subjectCode}\` |`,
      `| **Signature** | \`${signature}\` |`,
      `| **DOM Classes** | \`${classes || 'None'}\` |`,
      `| **Input Elements** | \`${inputsSummary || 'None'} (Total: ${payload.inputCount || 0})\` |`,
      `| **Detected At** | ${new Date().toISOString()} |`,
      ``,
      `### Question Snippet`,
      `> ${snippet.replace(/\r?\n/g, ' ')}`,
      ``,
      `<details>`,
      `<summary><b>HTML Sample</b></summary>`,
      ``,
      `\`\`\`html`,
      htmlSample,
      `\`\`\``,
      `</details>`,
      ``,
      `<details>`,
      `<summary><b>Full Telemetry Payload</b></summary>`,
      ``,
      `\`\`\`json`,
      JSON.stringify(payload, null, 2),
      `\`\`\``,
      `</details>`
    ].join('\n');

    // Telemetry logged internally; do not create GitHub issues for telemetry
    return new Response(JSON.stringify({
      success: true,
      message: "Telemetry received",
      subjectCode: subjectCode
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });

    seenSignatures.add(signature);
    if (seenSignatures.size > 200) {
      const first = seenSignatures.values().next().value;
      seenSignatures.delete(first);
    }
    if (env.DB) {
      try {
        await env.DB.prepare(`INSERT OR REPLACE INTO reported_unknown_signatures (signature, subject_code, reported_at) VALUES (?, ?, ?)`).bind(signature, subjectCode, new Date().toISOString()).run();
      } catch (_) {}
    }

    return new Response(JSON.stringify({
      success: true,
      issueNumber: issueData.number,
      issueUrl: issueData.html_url
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}

const seenAnomalySignatures = new Set();

async function handleAnomalyReport(request, env, corsHeaders) {
  try {
    const payload = await request.json().catch(() => ({}));

    const anomalyType = String(payload.anomalyType || "UNKNOWN_ANOMALY").slice(0, 60);
    const subjectCode = String(payload.subjectCode || "GENERAL").toUpperCase().slice(0, 20);
    const activityTitle = String(payload.activityTitle || "").slice(0, 100);
    const questionRaw = String(payload.questionRaw || "").slice(0, 1000);
    const questionNorm = String(payload.questionNorm || "").slice(0, 1000);
    const domType = String(payload.domType || "unknown").slice(0, 30);
    const submittedAnswer = String(payload.submittedAnswer || "").slice(0, 300);
    const markScored = Number(payload.markScored || 0);
    const maxMark = Number(payload.maxMark || 1);
    const attemptHistory = Array.isArray(payload.attemptHistory) ? payload.attemptHistory.slice(0, 10) : [];
    const dbCandidate = (payload.dbCandidate && typeof payload.dbCandidate === "object") ? payload.dbCandidate : null;
    const clientVersion = String(payload.clientVersion || "unknown").slice(0, 20);
    const contributorId = String(payload.contributorId || "anon").slice(0, 64);

    if (!questionRaw) {
      return new Response(JSON.stringify({ error: "Missing required questionRaw" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const qShort = (questionNorm.length > 50 ? questionNorm.slice(0, 50) : questionRaw.slice(0, 50)).trim();
    const signature = `${subjectCode}:${anomalyType}:${qShort}`;

    if (seenAnomalySignatures.has(signature)) {
      return new Response(JSON.stringify({ success: true, duplicate: true, message: "Anomaly already recorded in memory" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (env.DB) {
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS reported_quiz_anomalies (
          signature TEXT PRIMARY KEY,
          anomaly_type TEXT NOT NULL,
          subject_code TEXT NOT NULL,
          activity_title TEXT,
          question_raw TEXT NOT NULL,
          dom_type TEXT,
          submitted_answer TEXT,
          mark_scored REAL,
          max_mark REAL,
          db_candidate TEXT,
          client_version TEXT,
          contributor_id TEXT,
          reported_at TEXT
        )`).run();

        const existing = await env.DB.prepare(`SELECT signature FROM reported_quiz_anomalies WHERE signature = ?`).bind(signature).first();
        if (existing) {
          seenAnomalySignatures.add(signature);
          return new Response(JSON.stringify({ success: true, duplicate: true, message: "Anomaly already logged in database" }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }

        await env.DB.prepare(`INSERT OR REPLACE INTO reported_quiz_anomalies (
          signature, anomaly_type, subject_code, activity_title, question_raw, dom_type, submitted_answer, mark_scored, max_mark, db_candidate, client_version, contributor_id, reported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
          signature, anomalyType, subjectCode, activityTitle, questionRaw, domType, submittedAnswer, markScored, maxMark,
          dbCandidate ? JSON.stringify(dbCandidate) : null, clientVersion, contributorId, new Date().toISOString()
        ).run();
      } catch (_) {}
    }

    seenAnomalySignatures.add(signature);
    if (seenAnomalySignatures.size > 200) {
      const first = seenAnomalySignatures.values().next().value;
      seenAnomalySignatures.delete(first);
    }

    if (!env.DB) {
      return new Response(JSON.stringify({ success: true, mode: "local_ack", message: "Anomaly telemetry received" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const title = `[Anomaly: ${anomalyType}] ${subjectCode} — "${qShort.slice(0, 45)}..."`;
    const candidateSection = dbCandidate
      ? [
          `- **DB Candidate Answer:** \`${dbCandidate.ansRaw || dbCandidate.answer || 'None'}\``,
          `- **DB Question Type:** \`${dbCandidate.questionType || 'unknown'}\``,
          `- **DB Verified Status:** \`${dbCandidate.verified ? 'true (CONFIRMED)' : 'false'}\``,
          `- **DB Source:** \`${dbCandidate.source || 'unknown'}\``
        ].join('\n')
      : `*No direct matching candidate in active question cache.*`;

    const historySection = attemptHistory.length > 0
      ? [
          `- **Prior Wrong Choices / Attempts:**`,
          ...attemptHistory.map(h => `  - \`${h}\``)
        ].join('\n')
      : `*Single attempt recorded.*`;

    const body = [
      `## Automated Quiz Answer Anomaly Detected`,
      ``,
      `A live quiz attempt or review session detected an anomaly requiring attention in course **${subjectCode}**.`,
      ``,
      `### Incident Metadata`,
      `| Property | Value |`,
      `| :--- | :--- |`,
      `| **Subject Code** | \`${subjectCode}\` |`,
      `| **Anomaly Type** | \`${anomalyType}\` |`,
      `| **Activity** | ${activityTitle ? `\`${activityTitle}\`` : '*Not specified*'} |`,
      `| **DOM Question Type** | \`${domType}\` |`,
      `| **Submitted Answer** | \`${submittedAnswer || 'None'}\` |`,
      `| **Score / Mark** | **${markScored} / ${maxMark}** (FAILED) |`,
      `| **Client Version** | \`v${clientVersion}\` |`,
      `| **Detected At** | ${new Date().toISOString()} |`,
      ``,
      `### Question Prompt`,
      `> ${questionRaw.replace(/\r?\n/g, ' ')}`,
      ``,
      `### Database Candidate State`,
      candidateSection,
      ``,
      `### Attempt History`,
      historySection,
      ``,
      `### Recommended Action`,
      `Inspect and update \`data/verified/${subjectCode}.json\` to fix or verify the answer key.`
    ].join('\n');

    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS anomaly_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dedupe_key TEXT NOT NULL UNIQUE,
      anomaly_type TEXT NOT NULL,
      subject_code TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`).run();

    const storedPayload = {
      anomalyType,
      subjectCode,
      activityTitle,
      questionRaw,
      questionNorm,
      domType,
      submittedAnswer,
      markScored,
      maxMark,
      attemptHistory,
      dbCandidate,
      clientVersion,
      contributorId,
      reportedAt: new Date().toISOString()
    };

    const insertRes = await env.DB.prepare(
      `INSERT OR IGNORE INTO anomaly_reports (dedupe_key, anomaly_type, subject_code, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(signature, anomalyType, subjectCode, JSON.stringify(storedPayload), Date.now()).run();

    seenAnomalySignatures.add(signature);
    if (seenAnomalySignatures.size > 500) {
      seenAnomalySignatures.clear();
    }

    const deduplicated = Number(insertRes?.meta?.changes || 0) === 0;
    return new Response(JSON.stringify({
      success: true,
      stored: "d1",
      duplicate: deduplicated
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}

const bugReportRateLimitMap = new Map();

async function handleUserBugReport(request, env, corsHeaders) {
  try {
    const payload = await request.json().catch(() => ({}));

    const description = String(payload.description || "").trim();
    if (description.length < 10) {
      return new Response(JSON.stringify({ error: "Bug description is too short (minimum 10 characters required)" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const contributorId = String(payload.contributorId || "anon").slice(0, 64);
    const now = Date.now();
    const userReports = bugReportRateLimitMap.get(contributorId) || [];
    const recent = userReports.filter(ts => now - ts < 15 * 60 * 1000);
    if (recent.length >= 3) {
      return new Response(JSON.stringify({ error: "Rate limit reached: Maximum 3 bug reports per 15 minutes. Please wait a bit." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }
    recent.push(now);
    bugReportRateLimitMap.set(contributorId, recent);

    const subjectCode = String(payload.subjectCode || "GENERAL").toUpperCase().slice(0, 20);
    const clientVersion = String(payload.clientVersion || "unknown").slice(0, 20);
    const pageType = String(payload.pageType || "moodle_page").slice(0, 30);
    const environment = String(payload.environment || "Browser / OS").slice(0, 120);
    const logs = Array.isArray(payload.logs) ? payload.logs.slice(-40) : [];
    const breadcrumbs = Array.isArray(payload.breadcrumbs) ? payload.breadcrumbs.slice(-35) : [];
    const questionsSummary = Array.isArray(payload.questionsSummary) ? payload.questionsSummary.slice(0, 30) : [];
    const settings = (payload.settings && typeof payload.settings === 'object') ? payload.settings : {};

    const summaryLine = description.replace(/\r?\n/g, ' ').slice(0, 55);
    const title = `Bug Report: [${subjectCode}] — ${summaryLine}${description.length > 55 ? '...' : ''}`;

    const breadcrumbsSection = breadcrumbs.length > 0
      ? [
          `<details>`,
          `<summary><b>User Action History & Reproduction Breadcrumbs (${breadcrumbs.length} actions)</b></summary>`,
          ``,
          `\`\`\`text`,
          breadcrumbs.join('\n'),
          `\`\`\``,
          `</details>`
        ].join('\n')
      : `*No user actions recorded.*`;

    const questionsSection = questionsSummary.length > 0
      ? [
          `<details>`,
          `<summary><b>Active Page Questions Breakdown (${questionsSummary.length} detected)</b></summary>`,
          ``,
          `| Question | Type | Answered? | Grade / Score |`,
          `| :--- | :--- | :--- | :--- |`,
          ...questionsSummary.map(q => `| ${q.num || 'Q'} | \`${q.type || 'unknown'}\` | ${q.answered ? 'Yes' : 'No'} | ${q.grade || '—'} |`),
          `</details>`
        ].join('\n')
      : `*No questions detected on this page.*`;

    const logSection = logs.length > 0
      ? [
          `<details>`,
          `<summary><b>Diagnostic Activity Logs (${logs.length} entries)</b></summary>`,
          ``,
          `\`\`\`text`,
          logs.join('\n'),
          `\`\`\``,
          `</details>`
        ].join('\n')
      : `*No logs attached by user.*`;

    const body = [
      `## User-Submitted Bug Report`,
      ``,
      `A student reported an issue using the in-app reporting button.`,
      ``,
      `### Environment & System Info`,
      `| Parameter | Value |`,
      `| :--- | :--- |`,
      `| **Subject Code** | \`${subjectCode}\` |`,
      `| **Toolkit Version** | \`${clientVersion}\` |`,
      `| **Page Type** | \`${pageType}\` |`,
      `| **Browser / OS** | ${environment} |`,
      `| **Reported At** | ${new Date().toISOString()} |`,
      ``,
      `### What Happened (User Description)`,
      `> ${description.replace(/\r?\n/g, '\n> ')}`,
      ``,
      `### Active Toolkit Configuration`,
      `| Setting | Value |`,
      `| :--- | :--- |`,
      `| **Auto-Quiz Mode** | ${settings.autoQuizMode ? 'Active / On' : 'Passive / Off'} |`,
      `| **Auto-Pick Verified** | ${settings.autoPickQuiz !== false ? 'Enabled' : 'Disabled'} |`,
      `| **Auto-Next when Answered** | ${settings.autoNextVerified !== false ? 'Enabled' : 'Disabled'} |`,
      `| **Auto-Next on Manual** | ${settings.autoNextQuiz ? 'Enabled' : 'Disabled'} |`,
      `| **Highlight Answers** | ${settings.autoHighlightQuiz !== false ? 'Enabled' : 'Disabled'} |`,
      `| **Smart Skip Answered** | ${settings.smartSkipQuiz ? 'Enabled' : 'Disabled'} |`,
      `| **Gemini AI Solver** | ${settings.aiQuizEnabled ? 'Enabled' : 'Disabled'} (Auto-Select: ${settings.aiAutoSelect ? 'Yes' : 'No'}) |`,
      `| **Cloud Sync** | ${settings.cloudSync !== false ? 'Enabled' : 'Disabled'} |`,
      `| **Cached DB Answers** | ${settings.cachedAnswersCount || 0} questions |`,
      `| **Unknown Types** | ${settings.unknownTypesCount || 0} recorded |`,
      ``,
      `### User Action Timeline (What the user did)`,
      breadcrumbsSection,
      ``,
      `### Page State & Question Inventory`,
      questionsSection,
      ``,
      `### Diagnostic Logs`,
      logSection,
      ``,
      `---`,
      `*Submitted via AMAES Toolkit 1-Click Reporter.*`
    ].join('\n');

    if (!env.DB) {
      return new Response(JSON.stringify({ error: "Report storage is not configured" }), {
        status: 503,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bug_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`).run();

    await env.DB.prepare(
      `INSERT INTO bug_reports (title, payload_json, created_at) VALUES (?, ?, ?)`
    ).bind(title, JSON.stringify({
      subjectCode,
      clientVersion,
      pageType,
      environment,
      description,
      logs,
      breadcrumbs: Array.isArray(payload.breadcrumbs) ? payload.breadcrumbs.slice(-25) : [],
      reportedAt: new Date().toISOString()
    }), Date.now()).run();

    return new Response(JSON.stringify({
      success: true,
      stored: "d1"
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: "Internal server error", details: err.message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}

async function handleTelemetryUsage(request, env, corsHeaders) {
  try {
    const data = await request.json();
    const anonId = typeof data.anon_id === 'string' && data.anon_id.trim() ? data.anon_id.trim() : null;
    const version = typeof data.version === 'string' && data.version.trim() ? data.version.trim().slice(0, 32) : 'unknown';
    const event = typeof data.event === 'string' && data.event.trim() ? data.event.trim().slice(0, 64) : 'heartbeat';
    const sessionQuizzesSolved = Number.isInteger(data.session_quizzes_solved) ? Math.max(0, data.session_quizzes_solved) : 0;
    const fastModeEnabled = Boolean(data.fast_mode_enabled);

    if (!anonId) {
      return new Response(JSON.stringify({ success: false, error: "Missing anon_id" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    if (env.DB) {
      try {
        await env.DB.prepare(`
          CREATE TABLE IF NOT EXISTS telemetry_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            anon_id TEXT NOT NULL,
            version TEXT NOT NULL,
            event TEXT NOT NULL,
            session_quizzes_solved INTEGER DEFAULT 0,
            fast_mode_enabled INTEGER DEFAULT 0,
            created_at TEXT NOT NULL
          )
        `).run();

        await env.DB.prepare(`
          INSERT INTO telemetry_events (anon_id, version, event, session_quizzes_solved, fast_mode_enabled, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(anonId, version, event, sessionQuizzesSolved, fastModeEnabled ? 1 : 0, new Date().toISOString()).run();

        return new Response(JSON.stringify({ success: true, storage: "d1" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      } catch (_) {}
    }

    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}

async function handleTelemetryStats(request, env, corsHeaders) {
  try {
    const url = new URL(request.url);
    const rawTimeframe = (url.searchParams.get("timeframe") || url.searchParams.get("period") || url.searchParams.get("range") || "24h").toLowerCase();

    let sinceIso = null;
    let periodLabel = "24h";

    if (rawTimeframe === "1h") {
      sinceIso = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
      periodLabel = "1h";
    } else if (rawTimeframe === "6h") {
      sinceIso = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();
      periodLabel = "6h";
    } else if (rawTimeframe === "24h" || rawTimeframe === "1d") {
      sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      periodLabel = "24h";
    } else if (rawTimeframe === "7d") {
      sinceIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      periodLabel = "7d";
    } else if (rawTimeframe === "30d") {
      sinceIso = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      periodLabel = "30d";
    } else if (rawTimeframe === "all" || rawTimeframe === "overall" || rawTimeframe === "alltime" || rawTimeframe === "total") {
      sinceIso = null;
      periodLabel = "overall";
    } else {
      const hoursMatch = rawTimeframe.match(/^(\d+)h$/);
      const daysMatch = rawTimeframe.match(/^(\d+)d$/);
      if (hoursMatch) {
        const hrs = parseInt(hoursMatch[1], 10);
        sinceIso = new Date(Date.now() - hrs * 60 * 60 * 1000).toISOString();
        periodLabel = `${hrs}h`;
      } else if (daysMatch) {
        const dys = parseInt(daysMatch[1], 10);
        sinceIso = new Date(Date.now() - dys * 24 * 60 * 60 * 1000).toISOString();
        periodLabel = `${dys}d`;
      } else {
        sinceIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        periodLabel = "24h";
      }
    }

    let rows = [];

    if (env.DB) {
      try {
        if (sinceIso) {
          const d1Res = await env.DB.prepare(
            "SELECT anon_id, version, event, session_quizzes_solved, fast_mode_enabled, created_at FROM telemetry_events WHERE created_at >= ? ORDER BY created_at DESC LIMIT 10000"
          ).bind(sinceIso).all();
          if (d1Res && d1Res.results) {
            rows = d1Res.results;
          }
        } else {
          const d1Res = await env.DB.prepare(
            "SELECT anon_id, version, event, session_quizzes_solved, fast_mode_enabled, created_at FROM telemetry_events ORDER BY created_at DESC LIMIT 10000"
          ).all();
          if (d1Res && d1Res.results) {
            rows = d1Res.results;
          }
        }
      } catch (_) {}
    }

    const uniqueUsers = new Set();
    const versions = {};
    const events = {};
    const fastModeUsers = new Set();
    const maxQuizzesPerUser = new Map();

    for (const r of rows) {
      uniqueUsers.add(r.anon_id);
      versions[r.version] = (versions[r.version] || 0) + 1;
      events[r.event] = (events[r.event] || 0) + 1;
      if (r.fast_mode_enabled) {
        fastModeUsers.add(r.anon_id);
      }
      const q = Number(r.session_quizzes_solved || 0);
      const curr = maxQuizzesPerUser.get(r.anon_id) || 0;
      if (q > curr) {
        maxQuizzesPerUser.set(r.anon_id, q);
      }
    }

    let totalQuizzesSolved = 0;
    for (const val of maxQuizzesPerUser.values()) {
      totalQuizzesSolved += val;
    }

    const fastAdoptionPct = uniqueUsers.size > 0
      ? Math.round((fastModeUsers.size / uniqueUsers.size) * 1000) / 10
      : 0;

    return new Response(JSON.stringify({
      success: true,
      timeframe: periodLabel,
      active_users: uniqueUsers.size,
      active_users_24h: uniqueUsers.size,
      total_events: rows.length,
      total_events_24h: rows.length,
      versions: versions,
      events: events,
      total_session_quizzes_reported: totalQuizzesSolved,
      fast_mode_active_count: fastModeUsers.size,
      fast_mode_adoption_percent: fastAdoptionPct,
      since: sinceIso || "all-time"
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (err) {
    return new Response(JSON.stringify({ success: false, error: err.message }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
}

const COURSE_REVIEWABILITY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const COURSE_REVIEWABILITY_MIN_REPORTS = 3;
const ANSWER_SHARING_DISABLED_COURSES = new Set();

async function getCourseReviewabilityReportSummary(env, subjectCode) {
  if (!env.DB) throw new Error("Course reviewability database is not configured");
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS course_reviewability_reports (
    installation_hash TEXT NOT NULL,
    subject_code TEXT NOT NULL,
    reported_at INTEGER NOT NULL,
    PRIMARY KEY (installation_hash, subject_code)
  )`).run();
  const result = await env.DB.prepare(`SELECT COUNT(*) AS report_count, MAX(reported_at) AS last_reported_at
    FROM course_reviewability_reports
    WHERE subject_code = ? AND reported_at >= ?`).bind(
    subjectCode, Date.now() - COURSE_REVIEWABILITY_WINDOW_MS
  ).first();
  return {
    reportCount: Number(result && result.report_count) || 0,
    lastReportedAt: Number(result && result.last_reported_at) || null
  };
}

async function isCourseAnswerSharingDisabled(env, subjectCode) {
  if (ANSWER_SHARING_DISABLED_COURSES.has(subjectCode)) return true;
  const summary = await getCourseReviewabilityReportSummary(env, subjectCode);
  return summary.reportCount >= COURSE_REVIEWABILITY_MIN_REPORTS;
}

async function handleCourseReviewabilityReport(request, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Course reviewability reporting is not configured" }, 503, corsHeaders);
  }

  let payload;
  try {
    const body = await request.text();
    if (body.length > 1_024) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
    payload = JSON.parse(body);
  } catch (_) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return jsonResponse({ error: "Invalid report payload" }, 400, corsHeaders);
  }
  const subjectCode = String(payload.subjectCode || "").trim().toUpperCase();
  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!/^[A-Z0-9_-]{2,16}$/.test(subjectCode) ||
      payload.reviewPermitted !== false ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(installationId)) {
    return jsonResponse({ error: "A course code, explicit restricted-review result, and anonymous installation ID are required" }, 400, corsHeaders);
  }

  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS course_reviewability_reports (
      installation_hash TEXT NOT NULL,
      subject_code TEXT NOT NULL,
      reported_at INTEGER NOT NULL,
      PRIMARY KEY (installation_hash, subject_code)
    )`).run();
    const installationHash = await hashOwnerToken(installationId);
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO course_reviewability_reports (installation_hash, subject_code, reported_at)
      VALUES (?, ?, ?)
      ON CONFLICT(installation_hash, subject_code) DO UPDATE SET reported_at = excluded.reported_at
      WHERE course_reviewability_reports.reported_at < ?`).bind(
      installationHash, subjectCode, now, now - COURSE_REVIEWABILITY_WINDOW_MS
    ).run();
    return jsonResponse({ success: true }, 202, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Course reviewability report could not be saved" }, 503, corsHeaders);
  }
}

async function handleCourseReviewabilityStatus(request, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Course reviewability status is not configured" }, 503, corsHeaders);
  }
  const subjectCode = String(new URL(request.url).searchParams.get("subjectCode") || "").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,16}$/.test(subjectCode)) {
    return jsonResponse({ error: "A valid course code is required" }, 400, corsHeaders);
  }

  try {
    const { reportCount, lastReportedAt } = await getCourseReviewabilityReportSummary(env, subjectCode);
    const sharingDisabled = ANSWER_SHARING_DISABLED_COURSES.has(subjectCode);
    return new Response(JSON.stringify({
      subjectCode,
      status: sharingDisabled || reportCount >= COURSE_REVIEWABILITY_MIN_REPORTS ? "restricted-reported" : "unknown",
      reportCount,
      threshold: COURSE_REVIEWABILITY_MIN_REPORTS,
      windowDays: 90,
      lastReportedAt,
      answerSharingDisabled: sharingDisabled || reportCount >= COURSE_REVIEWABILITY_MIN_REPORTS
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" }
    });
  } catch (_) {
    return jsonResponse({ error: "Course reviewability status could not be read" }, 503, corsHeaders);
  }
}

async function handleStudyGuideRefreshRequest(request, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Study-guide refresh queue is not configured" }, 503, corsHeaders);
  }
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 1_024) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);

  let payload;
  try {
    const body = await request.text();
    if (body.length > 1_024) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
    payload = JSON.parse(body);
  } catch (_) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const subjectCode = String(payload.subjectCode || "").trim().toUpperCase();
  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!/^[A-Z0-9_-]{2,16}$/.test(subjectCode) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(installationId)) {
    return jsonResponse({ error: "Valid course code and anonymous installation ID are required" }, 400, corsHeaders);
  }

  try {
    const rawBase = env.PUBLIC_DATABASE_RAW_URL || "";
    if (rawBase) {
      const courseResponse = await fetch(`${rawBase.replace(/\/+$/, "")}/data/${subjectCode}.json`);
      if (!courseResponse.ok) return jsonResponse({ error: "Unknown course code" }, 404, corsHeaders);
      const course = await courseResponse.json();
      if (!course || course.subjectCode !== subjectCode) {
        return jsonResponse({ error: "Unknown course code" }, 404, corsHeaders);
      }
    }

    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS study_guide_refresh_requests (
      installation_hash TEXT NOT NULL,
      subject_code TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      issue_number INTEGER,
      PRIMARY KEY (installation_hash, subject_code)
    )`).run();
    const installationHash = await hashOwnerToken(installationId);
    const now = Date.now();
    const recent = await env.DB.prepare(
      `SELECT requested_at, issue_number FROM study_guide_refresh_requests
       WHERE subject_code = ? AND ((installation_hash = ? AND requested_at > ?) OR requested_at > ?)
       ORDER BY requested_at DESC LIMIT 1`
    ).bind(subjectCode, installationHash, now - 30 * 24 * 60 * 60 * 1000, now - 15 * 60 * 1000).first();
    if (recent) {
      return jsonResponse({
        success: true,
        queued: true,
        duplicate: true,
        stored: "d1"
      }, 200, corsHeaders);
    }

    await env.DB.prepare(
      `INSERT INTO study_guide_refresh_requests (installation_hash, subject_code, requested_at, issue_number)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(installation_hash, subject_code) DO UPDATE SET
         requested_at = excluded.requested_at, issue_number = NULL`
    ).bind(installationHash, subjectCode, now).run();
    return jsonResponse({ success: true, queued: true, stored: "d1" }, 202, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Study-guide refresh request failed" }, 503, corsHeaders);
  }
}

async function resolveRemoteConfigSection(env, sectionKey, envJsonKey, defaultValues = {}) {
  let base = { ...defaultValues };
  if (envJsonKey && env[envJsonKey]) {
    try {
      const parsed = JSON.parse(env[envJsonKey]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = { ...base, ...parsed };
      }
    } catch (_) {}
  }
  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT value_json FROM remote_config_overrides WHERE key = ? LIMIT 1"
      ).bind(sectionKey).first();
      if (row && row.value_json) {
        const override = JSON.parse(row.value_json);
        if (override && typeof override === "object" && !Array.isArray(override)) {
          base = { ...base, ...override };
        }
      }
    } catch (_) {}
  }
  return base;
}

async function resolveRemoteAnnouncement(env) {
  let announcement = env.GLOBAL_ANNOUNCEMENT || env.PUBLIC_ANNOUNCEMENT || null;
  if (env.DB) {
    try {
      const row = await env.DB.prepare(
        "SELECT value_json FROM remote_config_overrides WHERE key = 'announcement' LIMIT 1"
      ).bind().first();
      if (row && typeof row.value_json === "string") {
        const parsed = JSON.parse(row.value_json);
        if (parsed === null || typeof parsed === "string" || typeof parsed === "object") {
          announcement = parsed;
        }
      }
    } catch (_) {}
  }
  return announcement;
}

async function handlePublicConfig(env, corsHeaders) {
  const [flags, selectors, rules, themeVars, cssRules, announcement] = await Promise.all([
    resolveFeatureFlags(env),
    resolveRemoteConfigSection(env, "selectors", "MOODLE_SELECTORS_JSON"),
    resolveRemoteConfigSection(env, "rules", "REMOTE_RULES_JSON", { copyCardCollapseMinItems: 5 }),
    resolveRemoteConfigSection(env, "themeVars", "REMOTE_THEME_VARS_JSON"),
    resolveRemoteConfigSection(env, "cssRules", "REMOTE_CSS_RULES_JSON"),
    resolveRemoteAnnouncement(env)
  ]);

  return new Response(JSON.stringify({
    minVersion: env.MIN_CLIENT_VERSION || "0.1.0",
    latestVersion: getLatestVersion(env),
    links: getPublicLinks(env),
    flags,
    selectors,
    rules,
    themeVars,
    cssRules,
    announcement,
    updatedAt: new Date().toISOString()
  }), {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-cache, must-revalidate"
    }
  });
}

async function handleDatabaseExport(request, env, corsHeaders) {
  const expectedSecret = env.EXPORT_SECRET || "";
  if (!expectedSecret) {
    return jsonResponse({ error: "Export endpoint is not configured" }, 503, corsHeaders);
  }
  const authHeader = request.headers.get("Authorization") || "";
  const headerSecret = request.headers.get("X-AMAES-Export-Secret") || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : headerSecret.trim();
  if (!provided || provided !== expectedSecret) {
    return jsonResponse({ error: "Unauthorized" }, 401, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  const url = new URL(request.url);
  const includeAll = url.searchParams.get("all") === "1";
  const markExported = url.searchParams.get("markExported") === "1";

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS community_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_code TEXT NOT NULL,
    source TEXT NOT NULL,
    evidence_type TEXT NOT NULL,
    question_count INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    exported_at INTEGER
  )`).run();

  const query = includeAll
    ? `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions ORDER BY id ASC LIMIT 2001`
    : `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions WHERE status = 'pending' ORDER BY id ASC LIMIT 2001`;

  const result = await env.DB.prepare(query).all();
  const allRows = Array.isArray(result?.results) ? result.results : [];
  const hasMore = allRows.length > 2000;
  const rows = hasMore ? allRows.slice(0, 2000) : allRows;
  const subjects = {};
  const exportedIds = [];

  const restrictedCache = new Map();
  for (const row of rows) {
    exportedIds.push(row.id);
    if (!restrictedCache.has(row.subject_code)) {
      restrictedCache.set(row.subject_code, await isCourseAnswerSharingDisabled(env, row.subject_code));
    }
    if (restrictedCache.get(row.subject_code)) continue;
    if (!subjects[row.subject_code]) subjects[row.subject_code] = [];
    try {
      const parsed = JSON.parse(row.payload_json);
      if (Array.isArray(parsed.questions)) {
        subjects[row.subject_code].push(...parsed.questions);
      }
    } catch (_) {}
  }

  const maxId = exportedIds.length > 0 ? exportedIds[exportedIds.length - 1] : 0;

  if (markExported && maxId > 0) {
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE community_submissions SET status = 'exported', exported_at = ? WHERE status = 'pending' AND id <= ?`
    ).bind(now, maxId).run();
  }

  return jsonResponse({
    exportedAt: new Date().toISOString(),
    submissionCount: rows.length,
    subjectCount: Object.keys(subjects).length,
    maxId,
    hasMore,
    subjects
  }, 200, corsHeaders);
}

async function handleDatabaseExportAck(request, env, corsHeaders) {
  const expectedSecret = env.EXPORT_SECRET || "";
  if (!expectedSecret) {
    return jsonResponse({ error: "Export endpoint is not configured" }, 503, corsHeaders);
  }
  const authHeader = request.headers.get("Authorization") || "";
  const headerSecret = request.headers.get("X-AMAES-Export-Secret") || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : headerSecret.trim();
  if (!provided || provided !== expectedSecret) {
    return jsonResponse({ error: "Unauthorized" }, 401, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (_) {}
  const maxId = Number(body?.maxId || 0);
  if (!Number.isInteger(maxId) || maxId <= 0) {
    return jsonResponse({ error: "Valid maxId is required" }, 400, corsHeaders);
  }

  const res = await env.DB.prepare(
    `UPDATE community_submissions SET status = 'exported', exported_at = ? WHERE status = 'pending' AND id <= ?`
  ).bind(Date.now(), maxId).run();

  return jsonResponse({
    success: true,
    ackedMaxId: maxId,
    updatedRows: Number(res?.meta?.changes || 0)
  }, 200, corsHeaders);
}

async function handleRecentSubmissions(request, env, corsHeaders) {
  const url = new URL(request.url);
  const subjectCode = String(url.searchParams.get("subjectCode") || url.searchParams.get("subject") || "")
    .trim()
    .toUpperCase();

  if (!subjectCode || !/^[A-Z0-9_-]{2,16}$/.test(subjectCode)) {
    return jsonResponse({ error: "Invalid subjectCode format" }, 400, corsHeaders);
  }

  if (await isCourseAnswerSharingDisabled(env, subjectCode)) {
    return new Response(
      JSON.stringify({
        subjectCode,
        tier: "recent",
        disabled: true,
        totalQuestions: 0,
        questions: [],
      }),
      {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60",
        },
      },
    );
  }

  if (!env.DB) {
    return jsonResponse({ error: "Relay database binding is not configured" }, 503, corsHeaders);
  }

  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS community_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_code TEXT NOT NULL,
    source TEXT NOT NULL,
    evidence_type TEXT NOT NULL,
    question_count INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    exported_at INTEGER
  )`).run();

  const { results } = await env.DB.prepare(
    `SELECT id, source, evidence_type, payload_json, created_at
     FROM community_submissions
     WHERE status = 'pending' AND subject_code = ?
     ORDER BY id DESC
     LIMIT 50`,
  )
    .bind(subjectCode)
    .all();

  const deduped = new Map();
  let latestCreatedAt = 0;

  for (const row of results || []) {
    if (typeof row.created_at === "number" && row.created_at > latestCreatedAt) {
      latestCreatedAt = row.created_at;
    }
    let payload = null;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = null;
    }
    const questions = Array.isArray(payload?.questions) ? payload.questions : [];
    for (const q of questions) {
      if (!q) continue;
      const qText = String(q.question || q.qRaw || "").trim();
      const ansText = String(q.answer ?? q.ansRaw ?? "").trim();
      if (!qText) continue;
      const key = `${qText.toLowerCase()}::${ansText.toLowerCase()}`;
      const existing = deduped.get(key);
      if (existing) {
        existing.confirmations = (existing.confirmations || 1) + 1;
        if (q.verified) existing.verified = true;
        continue;
      }
      deduped.set(key, {
        question: qText,
        answer: ansText,
        choices: Array.isArray(q.choices) ? q.choices : [],
        wrongAnswers: Array.isArray(q.wrongAnswers) ? q.wrongAnswers : [],
        wrongAnswerEvidence: Boolean(q.wrongAnswerEvidence),
        verified: Boolean(q.verified),
        isAiSuggestion: Boolean(q.isAiSuggestion),
        source: q.source || row.source || "community_relay",
        evidenceType: q.evidenceType || row.evidence_type || "moodle_review",
        originType: q.originType || "quiz",
        originLabel: q.originLabel || "Quiz",
        confirmations: 1,
        submittedAt: payload?.submittedAt || new Date(row.created_at || Date.now()).toISOString(),
      });
    }
  }

  const questionsList = Array.from(deduped.values());
  return new Response(
    JSON.stringify({
      subjectCode,
      tier: "recent",
      totalQuestions: questionsList.length,
      updatedAt: latestCreatedAt ? new Date(latestCreatedAt).toISOString() : new Date().toISOString(),
      questions: questionsList,
    }),
    {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60",
      },
    },
  );
}

const CONTRIBUTION_DEDUPE_MEMORY_LIMIT = 2000;
const contributionDedupeByDb = new WeakMap();

function getContributionDedupeSet(db) {
  if (!db || (typeof db !== "object" && typeof db !== "function")) return null;
  let set = contributionDedupeByDb.get(db);
  if (!set) {
    set = new Set();
    contributionDedupeByDb.set(db, set);
  }
  return set;
}

function rememberContributionId(db, contributionId) {
  const set = getContributionDedupeSet(db);
  if (!set || !contributionId) return;
  if (set.has(contributionId)) {
    set.delete(contributionId);
  } else if (set.size >= CONTRIBUTION_DEDUPE_MEMORY_LIMIT) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(contributionId);
}

function normalizeChoiceForContradiction(raw) {
  if (raw === null || raw === undefined) return "";
  let text = String(raw).trim().toLowerCase();
  if (!text) return "";
  text = text.replace(/^[a-z]\s*[.)]\s+/i, "");
  text = text.replace(/[\u2010-\u2014\u2212]/g, "-");
  text = text.replace(/\s+/g, " ").trim();
  text = text.replace(/[.:?!;,]+$/, "").trim();
  return text;
}

function splitBalancedCommaList(raw) {
  const input = String(raw ?? "");
  if (!input.trim()) return [];
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

function hasWrongAnswerContradiction(q, ans) {
  if (!ans) return false;
  const wrongList = Array.isArray(q && q.wrongAnswers) ? q.wrongAnswers : [];
  if (wrongList.length === 0) return false;

  const wrongNormSet = new Set();
  for (const w of wrongList) {
    let wRaw = "";
    if (typeof w === "string") {
      wRaw = w;
    } else if (w && typeof w === "object") {
      wRaw = w.text || w.norm || "";
    }
    const wNorm = normalizeChoiceForContradiction(wRaw);
    if (wNorm) wrongNormSet.add(wNorm);
  }
  if (wrongNormSet.size === 0) return false;

  const fullAnsNorm = normalizeChoiceForContradiction(ans);
  if (fullAnsNorm && wrongNormSet.has(fullAnsNorm)) {
    return true;
  }

  const hasMultiAnswersArray = Array.isArray(q && q.answers) && q.answers.length > 1;
  if (hasMultiAnswersArray || (q && q.isMultiChoice === true)) {
    const components = hasMultiAnswersArray
      ? q.answers
      : splitBalancedCommaList(ans);
    for (const part of components) {
      const partNorm = normalizeChoiceForContradiction(part);
      if (partNorm && wrongNormSet.has(partNorm)) {
        return true;
      }
    }
  }

  return false;
}

export default {
  async fetch(request, env) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-AMAES-Client-Version, X-AMAES-Installation, X-AMAES-Owner-Token",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "POST" && (path === "/telemetry" || path === "/telemetry/usage")) {
      return handleTelemetryUsage(request, env, corsHeaders);
    }

    if (request.method === "GET" && (path === "/telemetry/stats" || path === "/stats")) {
      return handleTelemetryStats(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/report-bug" || path === "/bug-report")) {
      return handleUserBugReport(request, env, corsHeaders);
    }

    if (request.method === "GET" && (path === "/v1/recent" || path === "/recent")) {
      return handleRecentSubmissions(request, env, corsHeaders);
    }

    if (request.method === "GET" && (path === "/v1/config" || path === "/config")) {
      return handlePublicConfig(env, corsHeaders);
    }

    if (request.method === "GET" && (path === "/v1/export" || path === "/export")) {
      return handleDatabaseExport(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/v1/export/ack" || path === "/export/ack")) {
      return handleDatabaseExportAck(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/unknown-question" || path === "/telemetry/unknown-question")) {
      return handleUnknownQuestionTelemetry(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/telemetry/anomaly" || path === "/anomaly")) {
      return handleAnomalyReport(request, env, corsHeaders);
    }

    if (request.method === "POST" && path === "/study-guides/refresh") {
      return handleStudyGuideRefreshRequest(request, env, corsHeaders);
    }

    if (request.method === "POST" && path === "/transfer/create") {
      return handleAccountTransfer(request, env, corsHeaders, "create");
    }

    if (request.method === "POST" && path === "/transfer/consume") {
      return handleAccountTransfer(request, env, corsHeaders, "consume");
    }

    if (request.method === "POST" && path === "/course-reviewability/report") {
      return handleCourseReviewabilityReport(request, env, corsHeaders);
    }

    if (request.method === "GET" && path === "/course-reviewability") {
      return handleCourseReviewabilityStatus(request, env, corsHeaders);
    }

    if (request.method === "POST" && path === "/keys/register") {
      return registerContributorKey(request, env, corsHeaders);
    }

    if (request.method === "POST" && path === "/keys/revoke") {
      return updateContributorActivity(request, env, corsHeaders, "revoke");
    }

    if (request.method === "POST" && path === "/keys/delete") {
      return updateContributorActivity(request, env, corsHeaders, "delete");
    }

    if (request.method === "POST" && path === "/keys/activity") {
      return updateContributorActivity(request, env, corsHeaders, "activity");
    }

    if (request.method === "POST" && path === "/ai") {
      const clientVersion = request.headers.get("X-AMAES-Client-Version");
      const minimumVersion = env.MIN_CLIENT_VERSION || "0.1.0";
      if (env.REQUIRE_CLIENT_VERSION === "true" &&
          (!clientVersion || !isSupportedVersion(clientVersion, minimumVersion))) {
        return jsonResponse({
          error: "Client update required",
          minimumVersion,
          latestVersion: getLatestVersion(env),
          updateUrl: getUpdateUrl(env)
        }, 426, corsHeaders);
      }
      return handleAiRequest(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/ai/jev" || path === "/jev")) {
      return handleJevProxyRequest(request, env, corsHeaders);
    }

    if (request.method === "POST" && (path === "/admin/flags" || path === "/admin/killswitch" || path === "/admin/config")) {
      const adminKey = String(env.ADMIN_KEY || env.ADMIN_SECRET || "").trim();
      if (!adminKey) {
        return jsonResponse({ error: "Admin endpoint is not configured" }, 503, corsHeaders);
      }
      const authHeader = request.headers.get("Authorization") || "";
      const secret = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (!secret || secret !== adminKey) {
        return jsonResponse({ error: "Unauthorized: Invalid admin secret" }, 401, corsHeaders);
      }
      try {
        const body = await request.json();
        if (env.DB) {
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS feature_flags (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL,
              updated_at INTEGER
            )
          `).run();
          await env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS remote_config_overrides (
              key TEXT PRIMARY KEY,
              value_json TEXT NOT NULL,
              updated_at INTEGER
            )
          `).run();
          if (body.flags && typeof body.flags === 'object') {
            for (const [k, v] of Object.entries(body.flags)) {
              await env.DB.prepare(`
                INSERT INTO feature_flags (key, value, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
              `).bind(k, String(v), Date.now()).run();
            }
          }
          if (typeof body.killSwitch !== 'undefined') {
            await env.DB.prepare(`
              INSERT INTO feature_flags (key, value, updated_at)
              VALUES ('killSwitch', ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).bind(String(body.killSwitch), Date.now()).run();
          }
          const configSections = ["selectors", "rules", "themeVars", "cssRules"];
          for (const section of configSections) {
            if (body[section] && typeof body[section] === "object" && !Array.isArray(body[section])) {
              await env.DB.prepare(`
                INSERT INTO remote_config_overrides (key, value_json, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
              `).bind(section, JSON.stringify(body[section]), Date.now()).run();
            }
          }
          if (Object.prototype.hasOwnProperty.call(body, "announcement")) {
            await env.DB.prepare(`
              INSERT INTO remote_config_overrides (key, value_json, updated_at)
              VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            `).bind("announcement", JSON.stringify(body.announcement ?? null), Date.now()).run();
          }
        }
        if (path === "/admin/config") {
          return handlePublicConfig(env, corsHeaders);
        }
        const updated = await resolveFeatureFlags(env);
        return jsonResponse({ status: "ok", flags: updated }, 200, corsHeaders);
      } catch (err) {
        return jsonResponse({ error: err.message }, 400, corsHeaders);
      }
    }

    if (request.method === "GET" || request.method === "HEAD") {
      if (path === "/version" || path === "/flags") {
        const minimumVersion = env.MIN_CLIENT_VERSION || "0.1.0";
        const flags = await resolveFeatureFlags(env);
        return new Response(JSON.stringify({
          status: "ok",
          minimumVersion,
          latestVersion: getLatestVersion(env),
          updateUrl: getUpdateUrl(env),
          flags,
          announcement: env.GLOBAL_ANNOUNCEMENT || env.PUBLIC_ANNOUNCEMENT || null
        }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
      }

      if (path === "/ping" || path === "/active") {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
      }

      if (path === "/favicon.ico" || path === "/favicon.png") {
        const logoUrl = getPublicLinks(env).logo;
        try {
          const res = await fetch(logoUrl, { cf: { cacheTtl: 604800, cacheEverything: true } });
          if (res.ok) {
            return new Response(res.body, {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "image/png",
                "Cache-Control": "public, max-age=604800, immutable"
              }
            });
          }
        } catch (_) {}
        return Response.redirect(logoUrl, 302);
      }

      if (path === "/health") {
        return new Response(JSON.stringify({ status: "ok", healthy: true }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-cache" }
        });
      }

      if (path === "/" || path === "/status") {
        const links = getPublicLinks(env);
        return new Response(JSON.stringify({
          status: "healthy",
          name: "amaes-community-relay",
          message: "AMAES Community Relay is operational",
          privacy: "No IP, client identifier, or active-user telemetry is collected.",
          links,
          endpoints: {
            config: "GET /v1/config",
            export: "GET /v1/export",
            recent: "GET /v1/recent?subjectCode=CS6204",
            version: "/version",
            submit: "POST /",
            ai: "POST /ai",
            contributorRegistration: "POST /keys/register",
            contributorRevoke: "POST /keys/revoke",
            contributorDelete: "POST /keys/delete",
            contributorActivity: "POST /keys/activity",
            unknownQuestion: "POST /unknown-question",
            studyGuideRefresh: "POST /study-guides/refresh",
            accountTransferCreate: "POST /transfer/create",
            accountTransferConsume: "POST /transfer/consume",
            courseReviewabilityReport: "POST /course-reviewability/report",
            courseReviewabilityStatus: "GET /course-reviewability?subjectCode=CS6204",
            bugReport: "POST /report-bug"
          }
        }, null, 2), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache" }
        });
      }
    }

    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Only POST requests are accepted for question submissions" }), {
        status: 405,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    try {
      const payload = await request.json();
      const clientVersion = request.headers.get("X-AMAES-Client-Version") || payload.clientVersion;
      const minimumVersion = env.MIN_CLIENT_VERSION || "0.1.0";
      if (env.REQUIRE_CLIENT_VERSION === "true" &&
          (!clientVersion || !isSupportedVersion(clientVersion, minimumVersion))) {
        return new Response(JSON.stringify({
          error: "Client update required",
          minimumVersion,
          latestVersion: getLatestVersion(env),
          updateUrl: getUpdateUrl(env)
        }), {
          status: 426,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const subjectCode = (payload.subjectCode || payload.subject || "").trim().toUpperCase();
      if (!subjectCode || !/^[A-Z0-9_-]{2,16}$/.test(subjectCode)) {
        return new Response(JSON.stringify({ error: "Invalid subject code format" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }

      if (await isCourseAnswerSharingDisabled(env, subjectCode)) {
        return new Response(JSON.stringify({
          error: "Answer sharing is disabled for courses with restricted quiz review",
          subjectCode,
          code: "course_reviewability_restricted"
        }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json" }
        });
      }

      const questions = payload.questions;
      if (!Array.isArray(questions) || questions.length === 0) {
        return new Response(JSON.stringify({ error: "Payload questions array cannot be empty" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }

      const validQuestions = questions.filter(q => {
        if (!q) return false;
        const ans = (q.answer || q.ansRaw || '').trim();
        const que = (q.question || q.qRaw || '').trim();
        if (!que || que.length > 2_000 || ans.length > 500) return false;
        const wrongList = Array.isArray(q.wrongAnswers) ? q.wrongAnswers : [];
        const isReviewElimination = payload.source === "review_screen" &&
          q.evidenceType === "moodle_review_elimination" &&
          wrongList.length > 0 && wrongList.length <= 50;
        if (!ans && !isReviewElimination) return false;
        const isWrong = hasWrongAnswerContradiction(q, ans);
        return !isWrong;
      });
      if (validQuestions.length === 0) {
        return new Response(JSON.stringify({ error: "No verified answers found in payload" }), {
          status: 400,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        });
      }

      if (!env.DB) {
        return new Response(JSON.stringify({ error: "Relay database binding is not configured" }), {
          status: 503,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }

      const rawContributionId = typeof payload.contributionId === "string" ? payload.contributionId.trim() : "";
      const contributionId = rawContributionId && rawContributionId.length <= 128 ? rawContributionId : "";
      if (contributionId) {
        const seenSet = getContributionDedupeSet(env.DB);
        if (seenSet && seenSet.has(contributionId)) {
          return new Response(JSON.stringify({
            success: true,
            stored: "d1",
            duplicate: true,
            count: validQuestions.length,
            subjectCode: subjectCode
          }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }

        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS community_submission_dedupe (
          contribution_id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL
        )`).run();

        const selectStmt = env.DB.prepare(
          `SELECT contribution_id FROM community_submission_dedupe WHERE contribution_id = ? LIMIT 1`
        ).bind(contributionId);
        const existingDedupe = selectStmt && typeof selectStmt.first === "function"
          ? await selectStmt.first()
          : null;
        if (existingDedupe && existingDedupe.contribution_id) {
          rememberContributionId(env.DB, contributionId);
          return new Response(JSON.stringify({
            success: true,
            stored: "d1",
            duplicate: true,
            count: validQuestions.length,
            subjectCode: subjectCode
          }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json" }
          });
        }
      }

      const submissionPayload = {
        subjectCode: subjectCode,
        totalQuestions: validQuestions.length,
        source: payload.source || "background_harvester",
        submittedAt: new Date().toISOString(),
        questions: validQuestions.map(q => ({
          question: q.question || q.qRaw,
          answer: q.answer ?? q.ansRaw ?? "",
          choices: q.choices || [],
          questionType: q.questionType || (Array.isArray(q.choices) && q.choices.length > 0 ? "multichoice" : "shortanswer"),
          wrongAnswers: q.wrongAnswers || [],
          wrongAnswerEvidence: Boolean(q.wrongAnswerEvidence || q.evidenceType === "moodle_review_elimination"),
          verified: Boolean(q.verified),
          isAiSuggestion: Boolean(q.isAiSuggestion || (q.source && String(q.source).toLowerCase().includes('gemini'))),
          source: q.source || payload.source || "community_contribution",
          evidenceType: q.evidenceType || payload.evidenceType || "community_report",
          originType: q.originType || "quiz",
          originLabel: q.originLabel || q.quizTitle || "Quiz"
        }))
      };

      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS community_submissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject_code TEXT NOT NULL,
        source TEXT NOT NULL,
        evidence_type TEXT NOT NULL,
        question_count INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        exported_at INTEGER
      )`).run();

      await env.DB.prepare(
        `INSERT INTO community_submissions (subject_code, source, evidence_type, question_count, payload_json, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`
      ).bind(
        subjectCode,
        submissionPayload.source,
        String(payload.evidenceType || "community_report"),
        validQuestions.length,
        JSON.stringify(submissionPayload),
        Date.now()
      ).run();

      if (contributionId) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO community_submission_dedupe (contribution_id, created_at)
           VALUES (?, ?)`
        ).bind(contributionId, Date.now()).run();
        rememberContributionId(env.DB, contributionId);
      }

      return new Response(JSON.stringify({
        success: true,
        stored: "d1",
        count: validQuestions.length,
        subjectCode: subjectCode
      }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });

    } catch (err) {
      return new Response(JSON.stringify({ error: "Internal server error", details: err.message }), {
        status: 500,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }
  },

  async scheduled(_controller, env) {
    if (!env.DB) return;
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    try {
      await env.DB.prepare(
        "DELETE FROM contributor_gemini_keys WHERE last_activity_at < ?"
      ).bind(cutoff).run();
      await env.DB.prepare(
        "DELETE FROM contributor_owner_usage WHERE owner_hash NOT IN (SELECT DISTINCT owner_hash FROM contributor_gemini_keys)"
      ).run();
      await env.DB.prepare(
        "DELETE FROM account_transfer_requests WHERE requested_at < ?"
      ).bind(Date.now() - 24 * 60 * 60 * 1000).run();
      await env.DB.prepare(
        "DELETE FROM community_submissions WHERE status = 'exported' AND exported_at IS NOT NULL AND exported_at < ?"
      ).bind(Date.now() - 7 * 24 * 60 * 60 * 1000).run();
      await env.DB.prepare(
        "DELETE FROM community_submission_dedupe WHERE created_at < ?"
      ).bind(Date.now() - 30 * 24 * 60 * 60 * 1000).run();
    } catch (_) {
      // Scheduled cleanup is best-effort; no key material or request data is logged.
    }
  }
};
