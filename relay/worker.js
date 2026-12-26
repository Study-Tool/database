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

const LATEST_VERSION = "0.1.12";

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
const MAX_ACTIVE_KEYS_PER_OWNER = 5;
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

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(String(a || ""));
  const bBytes = enc.encode(String(b || ""));
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] || 0) ^ (bBytes[i] || 0);
  }
  return diff === 0;
}

function rememberBounded(set, key, maxSize) {
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

const RATE_LIMIT_MAX_KEYS = 2000;
const rateLimitMap = new Map();

function getRateLimitKey(request, fallback = "anon") {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  const installId = request.headers.get("X-AMAES-Installation") || "";
  const raw = (ip || installId || fallback || "anon").split(",")[0].trim();
  return raw.slice(0, 128) || "anon";
}

function checkRateLimit(bucket, key, limit = 60, windowMs = 60_000) {
  const now = Date.now();
  const mapKey = `${bucket}:${key}`;
  if (rateLimitMap.size >= RATE_LIMIT_MAX_KEYS) {
    for (const [k, entry] of rateLimitMap.entries()) {
      if (now - entry.windowStart >= entry.windowMs) {
        rateLimitMap.delete(k);
      }
    }
    while (rateLimitMap.size >= RATE_LIMIT_MAX_KEYS) {
      const oldestKey = rateLimitMap.keys().next().value;
      if (oldestKey === undefined) break;
      rateLimitMap.delete(oldestKey);
    }
  }
  const existing = rateLimitMap.get(mapKey);
  if (!existing || now - existing.windowStart >= windowMs) {
    rateLimitMap.set(mapKey, { windowStart: now, windowMs, count: 1 });
    return { allowed: true, remaining: limit - 1 };
  }
  if (existing.count >= limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.windowStart + windowMs - now) / 1000))
    };
  }
  existing.count += 1;
  rateLimitMap.delete(mapKey);
  rateLimitMap.set(mapKey, existing);
  return { allowed: true, remaining: limit - existing.count };
}

function decodeUtf8(bytes) {
  if (typeof TextDecoder === "function") {
    return new TextDecoder().decode(bytes);
  }
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if (b0 < 0xe0) {
      const b1 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if (b0 < 0xf0) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const cp = (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    }
  }
  return out;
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
    return { payload: JSON.parse(decodeUtf8(body)) };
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
      let flagRows = null;
      const cachedFlagRows = getIsolateReadCache(env, "public_flag_rows", 60_000);
      if (cachedFlagRows) {
        flagRows = JSON.parse(cachedFlagRows);
      } else {
        const rows = await env.DB.prepare("SELECT key, value FROM feature_flags").all();
        flagRows = rows && rows.results ? rows.results : [];
        setIsolateReadCache(env, "public_flag_rows", JSON.stringify(flagRows));
      }
      if (flagRows) {
        for (const r of flagRows) {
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

function quarantineSharedPoolKey(key, durationMs = SHARED_POOL_KEY_COOLDOWN_MS) {
  sharedPoolState.keyCooldowns.set(key, Date.now() + durationMs);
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

function normalizeModelHintForProvider(provider, modelHint) {
  const cleaned = cleanModelHint(modelHint);
  if (!cleaned) return "";
  if (provider === "gemini") {
    return cleaned.replace(/^models\//i, "");
  }
  return cleaned;
}

function isValidModelHintForProvider(provider, modelHint) {
  const normalized = normalizeModelHintForProvider(provider, modelHint);
  if (!normalized) return true;
  if (provider === "gemini") return /^gemini-[A-Za-z0-9._-]+$/i.test(normalized);
  if (provider === "anthropic") return /^claude-[A-Za-z0-9._-]+$/i.test(normalized);
  if (provider === "openai") return /^(?:gpt-[A-Za-z0-9._-]+|o[1-9][A-Za-z0-9._-]*|chatgpt-[A-Za-z0-9._-]+)$/i.test(normalized);
  if (provider === "openai_compatible") return Boolean(cleanModelHint(normalized));
  return false;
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
  const ipRl = checkRateLimit("register_ip", getRateLimitKey(request), 30, 60_000);
  if (!ipRl.allowed) {
    return new Response(JSON.stringify({ error: "Too many registration requests. Please slow down." }), {
      status: 429,
      headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(ipRl.retryAfterSeconds || 60) }
    });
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
  const cleanedHint = rawModelHint ? cleanModelHint(rawModelHint) : "";
  const modelHint = cleanedHint ? normalizeModelHintForProvider(provider, cleanedHint) : "";
  if (rawModelHint && (!cleanedHint || !modelHint)) {
    return jsonResponse({ error: "Invalid modelHint format" }, 400, corsHeaders);
  }
  if (modelHint && !isValidModelHintForProvider(provider, modelHint)) {
    return jsonResponse({ error: "Incompatible modelHint for selected provider" }, 400, corsHeaders);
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
    const ownerHash = await hashOwnerToken(ownerToken);
    const ownerRl = checkRateLimit("register_owner", ownerHash, 10, 60 * 60_000);
    if (!ownerRl.allowed) {
      return new Response(JSON.stringify({ error: "Too many key registrations for this owner. Please try again later." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(ownerRl.retryAfterSeconds || 3600) }
      });
    }
    const activeRow = await env.DB.prepare(
      "SELECT COUNT(*) AS active_count FROM contributor_gemini_keys WHERE owner_hash = ? AND revoked_at IS NULL"
    ).bind(ownerHash).first();
    if (Number(activeRow?.active_count || 0) >= MAX_ACTIVE_KEYS_PER_OWNER) {
      return jsonResponse({ error: "Maximum active contributor keys reached for this owner" }, 429, corsHeaders);
    }
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const leaseUntil = new Date(nowMs + CONTRIBUTOR_INACTIVITY_MS).toISOString();
    const keyId = crypto.randomUUID();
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

function isProviderAuthFailure(status, result = null) {
  if (status === 401 || status === 403) return true;
  if (status !== 400) return false;
  const provider = result?.provider || "gemini";
  if (provider !== "gemini") return false;
  const combined = [
    result?.errorReason,
    result?.errorCode,
    result?.errorStatus,
    result?.errorMessage
  ]
    .filter(v => v !== undefined && v !== null)
    .map(v => String(v))
    .join(" ")
    .toLowerCase();
  if (!combined) return false;
  return (
    combined.includes("api_key_invalid") ||
    combined.includes("api_key_service_blocked") ||
    combined.includes("api key not valid") ||
    combined.includes("api key expired") ||
    combined.includes("invalid api key")
  );
}

async function persistContributorCooldown(env, keyId, status, result = null) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const isAuthFailure = isProviderAuthFailure(status, result);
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
  const normalizedHint = normalizeModelHintForProvider(activeProvider, modelHint);
  const hint = normalizedHint && isValidModelHintForProvider(activeProvider, normalizedHint) ? normalizedHint : "";
  let safeBaseUrl = "";
  if (activeProvider === "openai_compatible") {
    safeBaseUrl = validateSafeBaseUrl(baseUrl);
    if (!safeBaseUrl) {
      return { ok: false, status: 400, provider: activeProvider, modelUsed: "" };
    }
  }

  let modelCandidates = [];
  if (hint) {
    modelCandidates = [hint];
  } else if (activeProvider === "gemini") {
    const primary = env.GEMINI_SHARED_MODEL || "gemini-2.0-flash";
    modelCandidates = Array.from(new Set([primary, "gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"]));
  } else if (activeProvider === "anthropic") {
    modelCandidates = ["claude-3-5-haiku-latest", "claude-3-5-sonnet-latest"];
  } else if (activeProvider === "openai") {
    modelCandidates = ["gpt-4o-mini", "gpt-4.1-mini"];
  } else {
    modelCandidates = [env.OPENAI_COMPATIBLE_DEFAULT_MODEL || "gpt-4o-mini"];
  }

  for (let i = 0; i < modelCandidates.length; i += 1) {
    const modelUsed = modelCandidates[i];
    let endpoint = "";
    const headers = { "Content-Type": "application/json" };
    let requestBody = null;

    if (activeProvider === "gemini") {
      const shouldDisableThinking = /^gemini-(?:2\.5|3)(?!.*pro)/i.test(modelUsed);
      endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelUsed)}:generateContent`;
      headers["x-goog-api-key"] = apiKey;
      requestBody = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens,
          ...(shouldDisableThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {})
        }
      };
    } else if (activeProvider === "anthropic") {
      endpoint = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      requestBody = {
        model: modelUsed,
        max_tokens: maxOutputTokens,
        messages: [{ role: "user", content: prompt }]
      };
    } else if (activeProvider === "openai") {
      endpoint = "https://api.openai.com/v1/chat/completions";
      headers["Authorization"] = `Bearer ${apiKey}`;
      requestBody = {
        model: modelUsed,
        max_tokens: maxOutputTokens,
        messages: [{ role: "user", content: prompt }]
      };
    } else {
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
      const errorReason = Array.isArray(data?.error?.details)
        ? (data.error.details.find(d => d && typeof d.reason === "string")?.reason || "")
        : "";
      const errorStatus = typeof data?.error?.status === "string" ? data.error.status : "";
      const errorCode = data?.error?.code !== undefined && data?.error?.code !== null ? String(data.error.code) : "";
      const errorMessage = typeof data?.error?.message === "string"
        ? data.error.message
        : (typeof data?.error === "string" ? data.error : "");
      const failResult = {
        ok: false,
        status: response.status,
        errorStatus,
        errorCode,
        errorReason,
        errorMessage,
        provider: activeProvider,
        modelUsed
      };
      if (response.status === 404 && !hint && i + 1 < modelCandidates.length) {
        continue;
      }
      return failResult;
    }

    let text = "";
    let finishReason = "";
    if (activeProvider === "gemini") {
      const parts = Array.isArray(data?.candidates?.[0]?.content?.parts)
        ? data.candidates[0].content.parts
        : [];
      text = parts
        .filter(p => p && !p.thought && typeof p.text === "string")
        .map(p => p.text)
        .join("")
        .trim();
      finishReason = String(data?.candidates?.[0]?.finishReason || "").trim();
    } else if (activeProvider === "anthropic") {
      text = Array.isArray(data?.content)
        ? data.content.filter(block => block && block.type === "text" && block.text).map(block => block.text).join("\n").trim()
        : "";
    } else {
      text = String(data?.choices?.[0]?.message?.content || "").trim();
    }
    if (!text) {
      return { ok: false, status: 503, finishReason, provider: activeProvider, modelUsed };
    }
    return { ok: true, status: 200, text, provider: activeProvider, modelUsed };
  }

  return { ok: false, status: 503, provider: activeProvider, modelUsed: "" };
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
        const isContentFinishFailure = result.finishReason === "MAX_TOKENS" || result.finishReason === "SAFETY" || result.finishReason === "RECITATION";
        if (!request.signal?.aborted && !isContentFinishFailure) {
          await persistContributorCooldown(env, row.key_id, result.status || 503, result);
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
    ? Math.min(2048, Math.max(16, payload.maxOutputTokens))
    : 128;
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
        const isContentFinishFailure = result.finishReason === "MAX_TOKENS" || result.finishReason === "SAFETY" || result.finishReason === "RECITATION";
        const isAuthFail = isProviderAuthFailure(result.status, result);
        if (!isContentFinishFailure && (isAuthFail || result.status === 429 || result.status >= 500)) {
          quarantineSharedPoolKey(key, isAuthFail ? CONTRIBUTOR_AUTH_FAILURE_COOLDOWN_MS : SHARED_POOL_KEY_COOLDOWN_MS);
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
    const minuteCutoffIso = new Date(nowMs - CONTRIBUTOR_WINDOW_MS).toISOString();
    const dayCutoffIso = new Date(nowMs - CONTRIBUTOR_DAY_MS).toISOString();
    const query = requestedProvider
      ? `SELECT * FROM contributor_gemini_keys
         WHERE mode IN ('contributor', 'community') AND revoked_at IS NULL
           AND COALESCE(paused_by_owner, 0) = 0
           AND (cooldown_until IS NULL OR cooldown_until <= ?)
           AND last_activity_at <= ?
           AND in_flight_count < ?
           AND (key_window_started_at IS NULL OR key_window_started_at = '' OR key_window_started_at <= ? OR key_window_count < ?)
           AND (daily_community_count = 0 OR daily_window_started_at IS NULL OR daily_window_started_at = '' OR daily_window_started_at <= ? OR daily_community_count < (CASE WHEN mode = 'community' THEN ? ELSE ? END))
           AND COALESCE(provider, 'gemini') = ?
         ORDER BY
           CASE WHEN daily_window_started_at IS NULL OR daily_window_started_at = '' OR daily_window_started_at <= ? THEN 0 ELSE daily_community_count END ASC,
           in_flight_count ASC,
           last_activity_at ASC
         LIMIT 20`
      : `SELECT * FROM contributor_gemini_keys
         WHERE mode IN ('contributor', 'community') AND revoked_at IS NULL
           AND COALESCE(paused_by_owner, 0) = 0
           AND (cooldown_until IS NULL OR cooldown_until <= ?)
           AND last_activity_at <= ?
           AND in_flight_count < ?
           AND (key_window_started_at IS NULL OR key_window_started_at = '' OR key_window_started_at <= ? OR key_window_count < ?)
           AND (daily_community_count = 0 OR daily_window_started_at IS NULL OR daily_window_started_at = '' OR daily_window_started_at <= ? OR daily_community_count < (CASE WHEN mode = 'community' THEN ? ELSE ? END))
         ORDER BY
           CASE WHEN daily_window_started_at IS NULL OR daily_window_started_at = '' OR daily_window_started_at <= ? THEN 0 ELSE daily_community_count END ASC,
           in_flight_count ASC,
           last_activity_at ASC
         LIMIT 20`;
    const stmt = env.DB.prepare(query);
    const candidatesRes = requestedProvider
      ? await stmt.bind(
          nowIso,
          cutoffIso,
          CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY,
          minuteCutoffIso,
          CONTRIBUTOR_MAX_REQUESTS_PER_KEY,
          dayCutoffIso,
          COMMUNITY_KEY_DAILY_LIMIT,
          CONTRIBUTOR_KEY_DAILY_LIMIT,
          requestedProvider,
          dayCutoffIso
        ).all()
      : await stmt.bind(
          nowIso,
          cutoffIso,
          CONTRIBUTOR_MAX_IN_FLIGHT_PER_KEY,
          minuteCutoffIso,
          CONTRIBUTOR_MAX_REQUESTS_PER_KEY,
          dayCutoffIso,
          COMMUNITY_KEY_DAILY_LIMIT,
          CONTRIBUTOR_KEY_DAILY_LIMIT,
          dayCutoffIso
        ).all();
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
        const isContentFinishFailure = result.finishReason === "MAX_TOKENS" || result.finishReason === "SAFETY" || result.finishReason === "RECITATION";
        if (!request.signal?.aborted && !isContentFinishFailure) {
          await persistContributorCooldown(env, candidate.key_id, result.status || 503, result);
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
    const rl = checkRateLimit("unknown", getRateLimitKey(request), 60, 60_000);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: "Too many requests. Please slow down." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(rl.retryAfterSeconds || 60) }
      });
    }

    const parsed = await readBoundedJson(request, 32_768);
    if (parsed.tooLarge) {
      return jsonResponse({ error: "Telemetry payload is too large" }, 413, corsHeaders);
    }
    if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
    }
    const payload = parsed.payload;

    const rawSignature = typeof payload.signature === "string" ? payload.signature.trim() : "";
    if (!rawSignature) {
      return jsonResponse({ error: "Missing required signature" }, 400, corsHeaders);
    }
    const signature = rawSignature.slice(0, 120);
    const subjectCode = String(payload.subjectCode || "GENERAL").trim().toUpperCase().slice(0, 20) || "GENERAL";

    if (seenSignatures.has(signature)) {
      return jsonResponse({ success: true, duplicate: true, message: "Already recorded in memory" }, 200, corsHeaders);
    }

    if (env.DB) {
      try {
        const existing = await env.DB.prepare(
          "SELECT signature FROM reported_unknown_signatures WHERE signature = ?"
        ).bind(signature).first();
        if (existing) {
          rememberBounded(seenSignatures, signature, 500);
          return jsonResponse({ success: true, duplicate: true, message: "Signature already reported" }, 200, corsHeaders);
        }
        await env.DB.prepare(
          "INSERT OR REPLACE INTO reported_unknown_signatures (signature, subject_code, reported_at) VALUES (?, ?, ?)"
        ).bind(signature, subjectCode, new Date().toISOString()).run();
        rememberBounded(seenSignatures, signature, 500);
        return jsonResponse({ success: true, stored: "d1", duplicate: false, subjectCode }, 200, corsHeaders);
      } catch (_) {
        rememberBounded(seenSignatures, signature, 500);
        return jsonResponse({ success: true, mode: "local_ack", message: "Telemetry received", subjectCode }, 200, corsHeaders);
      }
    }

    rememberBounded(seenSignatures, signature, 500);
    return jsonResponse({ success: true, mode: "local_ack", message: "Telemetry received", subjectCode }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ success: false, error: "Internal server error" }, 500, corsHeaders);
  }
}

const seenAnomalySignatures = new Set();

async function handleAnomalyReport(request, env, corsHeaders) {
  try {
    const rl = checkRateLimit("anomaly", getRateLimitKey(request), 60, 60_000);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: "Too many requests. Please slow down." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(rl.retryAfterSeconds || 60) }
      });
    }

    const parsed = await readBoundedJson(request, 65_536);
    if (parsed.tooLarge) {
      return jsonResponse({ error: "Anomaly payload is too large" }, 413, corsHeaders);
    }
    if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
    }
    const payload = parsed.payload;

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
      return jsonResponse({ error: "Missing required questionRaw" }, 400, corsHeaders);
    }

    const qShort = (questionNorm.length > 50 ? questionNorm.slice(0, 50) : questionRaw.slice(0, 50)).trim();
    const signature = `${subjectCode}:${anomalyType}:${qShort}`;

    if (seenAnomalySignatures.has(signature)) {
      return jsonResponse({ success: true, duplicate: true, message: "Anomaly already recorded in memory" }, 200, corsHeaders);
    }

    if (env.DB) {
      try {
        const existing = await env.DB.prepare(
          "SELECT signature FROM reported_quiz_anomalies WHERE signature = ?"
        ).bind(signature).first();
        if (existing) {
          rememberBounded(seenAnomalySignatures, signature, 500);
          return jsonResponse({ success: true, duplicate: true, message: "Anomaly already logged in database" }, 200, corsHeaders);
        }

        await env.DB.prepare(`INSERT OR REPLACE INTO reported_quiz_anomalies (
          signature, anomaly_type, subject_code, activity_title, question_raw, dom_type, submitted_answer, mark_scored, max_mark, db_candidate, client_version, contributor_id, reported_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
          signature, anomalyType, subjectCode, activityTitle, questionRaw, domType, submittedAnswer, markScored, maxMark,
          dbCandidate ? JSON.stringify(dbCandidate) : null, clientVersion, contributorId, new Date().toISOString()
        ).run();
      } catch (_) {}
    }

    rememberBounded(seenAnomalySignatures, signature, 500);

    if (!env.DB) {
      return jsonResponse({ success: true, mode: "local_ack", message: "Anomaly telemetry received" }, 200, corsHeaders);
    }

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

    const deduplicated = Number(insertRes?.meta?.changes || 0) === 0;
    return jsonResponse({
      success: true,
      stored: "d1",
      duplicate: deduplicated
    }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ success: false, error: "Internal server error" }, 500, corsHeaders);
  }
}

const BUG_REPORT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const BUG_REPORT_RATE_LIMIT_MAX_KEYS = 1000;
const bugReportRateLimitMap = new Map();

async function handleUserBugReport(request, env, corsHeaders) {
  try {
    const parsed = await readBoundedJson(request, 131_072);
    if (parsed.tooLarge) {
      return jsonResponse({ error: "Bug report payload is too large" }, 413, corsHeaders);
    }
    if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
    }
    const payload = parsed.payload;

    const description = String(payload.description || "").trim();
    if (description.length < 10) {
      return jsonResponse({ error: "Bug description is too short (minimum 10 characters required)" }, 400, corsHeaders);
    }

    const contributorId = String(payload.contributorId || "anon").slice(0, 64);
    const now = Date.now();
    if (bugReportRateLimitMap.size >= BUG_REPORT_RATE_LIMIT_MAX_KEYS) {
      for (const [k, timestamps] of bugReportRateLimitMap.entries()) {
        const active = timestamps.filter(ts => now - ts < BUG_REPORT_RATE_LIMIT_WINDOW_MS);
        if (active.length === 0) {
          bugReportRateLimitMap.delete(k);
        } else {
          bugReportRateLimitMap.set(k, active);
        }
      }
      while (bugReportRateLimitMap.size >= BUG_REPORT_RATE_LIMIT_MAX_KEYS) {
        const oldestKey = bugReportRateLimitMap.keys().next().value;
        if (oldestKey === undefined) break;
        bugReportRateLimitMap.delete(oldestKey);
      }
    }

    const userReports = bugReportRateLimitMap.get(contributorId) || [];
    const recent = userReports.filter(ts => now - ts < BUG_REPORT_RATE_LIMIT_WINDOW_MS);
    if (recent.length >= 3) {
      return jsonResponse({ error: "Rate limit reached: Maximum 3 bug reports per 15 minutes. Please wait a bit." }, 429, corsHeaders);
    }
    recent.push(now);
    bugReportRateLimitMap.delete(contributorId);
    bugReportRateLimitMap.set(contributorId, recent);

    const subjectCode = String(payload.subjectCode || "GENERAL").toUpperCase().slice(0, 20);
    const clientVersion = String(payload.clientVersion || "unknown").slice(0, 20);
    const pageType = String(payload.pageType || "moodle_page").slice(0, 30);
    const environment = String(payload.environment || "Browser / OS").slice(0, 120);
    const logs = Array.isArray(payload.logs) ? payload.logs.slice(-40) : [];
    const breadcrumbs = Array.isArray(payload.breadcrumbs) ? payload.breadcrumbs.slice(-35) : [];
    const questionsSummary = Array.isArray(payload.questionsSummary) ? payload.questionsSummary.slice(0, 30) : [];
    const settings = (payload.settings && typeof payload.settings === "object" && !Array.isArray(payload.settings)) ? payload.settings : {};

    const summaryLine = description.replace(/\r?\n/g, " ").slice(0, 55);
    const title = `Bug Report: [${subjectCode}] — ${summaryLine}${description.length > 55 ? "..." : ""}`;

    if (!env.DB) {
      return jsonResponse({ error: "Report storage is not configured" }, 503, corsHeaders);
    }

    await env.DB.prepare(
      `INSERT INTO bug_reports (title, payload_json, created_at) VALUES (?, ?, ?)`
    ).bind(title, JSON.stringify({
      subjectCode,
      clientVersion,
      pageType,
      environment,
      description,
      logs,
      breadcrumbs,
      questionsSummary,
      settings,
      reportedAt: new Date().toISOString()
    }), Date.now()).run();

    return jsonResponse({
      success: true,
      stored: "d1"
    }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
  }
}

async function handleTelemetryUsage(request, env, corsHeaders) {
  try {
    const rl = checkRateLimit("telemetry", getRateLimitKey(request), 60, 60_000);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: "Too many requests. Please slow down." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(rl.retryAfterSeconds || 60) }
      });
    }

    const parsed = await readBoundedJson(request, 8_192);
    if (parsed.tooLarge) {
      return jsonResponse({ error: "Telemetry payload is too large" }, 413, corsHeaders);
    }
    if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return jsonResponse({ success: false, error: "Invalid JSON request" }, 400, corsHeaders);
    }
    const data = parsed.payload;
    const anonId = typeof data.anon_id === "string" && data.anon_id.trim() ? data.anon_id.trim() : null;
    const version = typeof data.version === "string" && data.version.trim() ? data.version.trim().slice(0, 32) : "unknown";
    const event = typeof data.event === "string" && data.event.trim() ? data.event.trim().slice(0, 64) : "heartbeat";
    const sessionQuizzesSolved = Number.isInteger(data.session_quizzes_solved) ? Math.max(0, data.session_quizzes_solved) : 0;
    const fastModeEnabled = Boolean(data.fast_mode_enabled);

    if (!anonId) {
      return jsonResponse({ success: false, error: "Missing anon_id" }, 400, corsHeaders);
    }

    if (env.DB) {
      try {
        await env.DB.prepare(`
          INSERT INTO telemetry_events (anon_id, version, event, session_quizzes_solved, fast_mode_enabled, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).bind(anonId, version, event, sessionQuizzesSolved, fastModeEnabled ? 1 : 0, new Date().toISOString()).run();

        return jsonResponse({ success: true, storage: "d1" }, 200, corsHeaders);
      } catch (_) {}
    }

    return jsonResponse({ success: true }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ success: false, error: "Internal server error" }, 500, corsHeaders);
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
  } catch (_) {
    return jsonResponse({ success: false, error: "Internal server error" }, 500, corsHeaders);
  }
}

const PORTAL_PAGE_TYPES = new Set([
  "home",
  "courses",
  "programs",
  "search",
  "community",
  "requests",
  "install",
  "dashboard",
  "course",
  "program"
]);
const PORTAL_SUBJECT_CODE_RE = /^(?:[A-Z]{2,8}\d{3,5}[A-Z]?|UNCATEGORIZED)$/;
const COMMUNITY_FORUM_CHANNELS = new Set(["GENERAL", "TOOLKIT", "SHS", "REVIEWS"]);

function isValidCommunitySubject(code) {
  return COMMUNITY_FORUM_CHANNELS.has(code) || PORTAL_SUBJECT_CODE_RE.test(code);
}
const PORTAL_PROGRAM_SLUG_RE = /^[a-z0-9-]{2,64}$/;
const PORTAL_BOT_UA_RE = /(bot|crawl|spider|slurp|headless|lighthouse|curl|wget|python|go-http|discordbot|telegrambot|facebookexternalhit|whatsapp|preview)/i;

function getAllowedPortalOrigin(env) {
  return env.PORTAL_ORIGIN || "https://study-tool-amaes.pages.dev";
}

async function handlePortalView(request, env) {
  const allowedOrigin = getAllowedPortalOrigin(env);
  const originHeaders = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Vary": "Origin"
  };

  if (request.headers.get("Origin") !== allowedOrigin) {
    return jsonResponse({ counted: false, error: "Forbidden origin" }, 403, originHeaders);
  }

  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ counted: false, error: "Automated traffic is excluded" }, 403, originHeaders);
  }

  const ip = (request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "anon")
    .split(",")[0]
    .trim();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const utcDate = nowIso.slice(0, 10);
  const month = nowIso.slice(0, 7);
  const salt = String(env.PORTAL_VIEW_SALT || env.EXPORT_SECRET || env.ADMIN_KEY || "amaes-portal-view-salt");
  const ipHash = (await hashOwnerToken(`${ip}|${utcDate}|${salt}`)).slice(0, 24);

  const rl = checkRateLimit("portal_views", ipHash, 30, 60_000);
  if (!rl.allowed) {
    return new Response(JSON.stringify({ counted: false, error: "Too many requests. Please slow down." }), {
      status: 429,
      headers: {
        ...originHeaders,
        "Content-Type": "application/json",
        "Retry-After": String(rl.retryAfterSeconds || 60)
      }
    });
  }

  const parsed = await readBoundedJson(request, 2048);
  if (parsed.tooLarge) {
    return jsonResponse({ counted: false, error: "Portal view payload is too large" }, 413, originHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ counted: false, error: "Invalid JSON request" }, 400, originHeaders);
  }

  const payload = parsed.payload;
  const pageType = typeof payload.pageType === "string" ? payload.pageType.trim() : "";
  if (!PORTAL_PAGE_TYPES.has(pageType)) {
    return jsonResponse({ counted: false, error: "Invalid pageType" }, 400, originHeaders);
  }

  if (payload.subjectCode !== undefined && payload.subjectCode !== null && typeof payload.subjectCode !== "string") {
    return jsonResponse({ counted: false, error: "Invalid subjectCode" }, 400, originHeaders);
  }
  const rawSubjectCode = typeof payload.subjectCode === "string" ? payload.subjectCode.trim().toUpperCase() : "";
  if (pageType === "course") {
    if (!rawSubjectCode || !PORTAL_SUBJECT_CODE_RE.test(rawSubjectCode)) {
      return jsonResponse({ counted: false, error: "Valid subjectCode is required for course views" }, 400, originHeaders);
    }
  } else if (rawSubjectCode !== "" && !PORTAL_SUBJECT_CODE_RE.test(rawSubjectCode)) {
    return jsonResponse({ counted: false, error: "Invalid subjectCode" }, 400, originHeaders);
  }
  const subjectCode = pageType === "course" ? rawSubjectCode : "";

  if (payload.programSlug !== undefined && payload.programSlug !== null && typeof payload.programSlug !== "string") {
    return jsonResponse({ counted: false, error: "Invalid programSlug" }, 400, originHeaders);
  }
  const rawProgramSlug = typeof payload.programSlug === "string" ? payload.programSlug.trim() : "";
  if (rawProgramSlug !== "" && !PORTAL_PROGRAM_SLUG_RE.test(rawProgramSlug)) {
    return jsonResponse({ counted: false, error: "Invalid programSlug" }, 400, originHeaders);
  }
  const programSlug = pageType === "program" ? rawProgramSlug : "";

  if (!env.DB) {
    return jsonResponse({ error: "Portal view tracking is not configured" }, 503, originHeaders);
  }

  const bucket15m = Math.floor(nowMs / (15 * 60 * 1000));
  const canonicalPath = pageType === "course"
    ? `course:${subjectCode}`
    : (pageType === "program" && programSlug ? `program:${programSlug}` : pageType);
  const dedupeKey = await hashOwnerToken(`${ip}|${utcDate}|${salt}|${canonicalPath}|${bucket15m}`);
  const expiresAt = (bucket15m + 1) * 15 * 60 * 1000;

  try {
    const dedupeRes = await env.DB.prepare(
      "INSERT OR IGNORE INTO portal_view_dedupe (dedupe_key, expires_at) VALUES (?, ?)"
    ).bind(dedupeKey, expiresAt).run();
    if (Number(dedupeRes?.meta?.changes || 0) === 0) {
      return jsonResponse({ success: true, counted: false, deduplicated: true }, 200, originHeaders);
    }

    await env.DB.prepare(
      `INSERT INTO portal_monthly_stats (month, metric_type, metric_key, views, updated_at)
       VALUES (?, 'page', ?, 1, ?)
       ON CONFLICT(month, metric_type, metric_key)
       DO UPDATE SET views = portal_monthly_stats.views + 1, updated_at = excluded.updated_at`
    ).bind(month, pageType, nowIso).run();

    if (pageType === "course" && subjectCode) {
      await env.DB.prepare(
        `INSERT INTO portal_monthly_stats (month, metric_type, metric_key, views, updated_at)
         VALUES (?, 'subject', ?, 1, ?)
         ON CONFLICT(month, metric_type, metric_key)
         DO UPDATE SET views = portal_monthly_stats.views + 1, updated_at = excluded.updated_at`
      ).bind(month, subjectCode, nowIso).run();
    }

    invalidateIsolateReadCache(env, "portal_stats");
    return jsonResponse({
      success: true,
      counted: true,
      month,
      pageType,
      ...(subjectCode ? { subjectCode } : {})
    }, 202, originHeaders);
  } catch (_) {
    return jsonResponse({ error: "Portal view tracking is temporarily unavailable" }, 503, originHeaders);
  }
}

async function handlePortalStats(request, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Portal stats are not configured" }, 503, corsHeaders);
  }

  const url = new URL(request.url);
  const rawMonth = url.searchParams.get("month");
  let filterMonth = "";
  if (rawMonth !== null && rawMonth !== "") {
    const trimmed = rawMonth.trim();
    if (!/^\d{4}-\d{2}$/.test(trimmed)) {
      return jsonResponse({ error: "Invalid month parameter (expected YYYY-MM)" }, 400, corsHeaders);
    }
    filterMonth = trimmed;
  }

  const statsCacheKey = `portal_stats|${filterMonth}`;
  const cachedStats = getIsolateReadCache(env, statsCacheKey, 60_000);
  if (cachedStats) {
    return new Response(cachedStats, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  }

  try {
    const stmt = filterMonth
      ? env.DB.prepare(
          "SELECT month, metric_type, metric_key, views FROM portal_monthly_stats WHERE month = ? ORDER BY month ASC, metric_type ASC, metric_key ASC"
        ).bind(filterMonth)
      : env.DB.prepare(
          "SELECT month, metric_type, metric_key, views FROM portal_monthly_stats ORDER BY month ASC, metric_type ASC, metric_key ASC"
        );
    const res = await stmt.all();
    const rows = Array.isArray(res?.results) ? res.results : [];
    const months = {};
    for (const row of rows) {
      const m = String(row.month || "").trim();
      const type = String(row.metric_type || "").trim();
      const key = String(row.metric_key || "").trim();
      const views = Number(row.views || 0);
      if (!m || !key || !Number.isFinite(views) || views < 0) continue;
      if (!months[m]) {
        months[m] = { pageviews: 0, pages: {}, subjects: {} };
      }
      if (type === "page") {
        months[m].pages[key] = (months[m].pages[key] || 0) + views;
        months[m].pageviews += views;
      } else if (type === "subject") {
        months[m].subjects[key] = (months[m].subjects[key] || 0) + views;
      }
    }

    const statsBody = JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      months
    });
    setIsolateReadCache(env, statsCacheKey, statsBody);
    return new Response(statsBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "Portal stats are temporarily unavailable" }, 503, corsHeaders);
  }
}

async function handlePortalSiteRating(request, env) {
  const allowedOrigin = getAllowedPortalOrigin(env);
  const originHeaders = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Vary": "Origin"
  };

  if (request.headers.get("Origin") !== allowedOrigin) {
    return jsonResponse({ ok: false, error: "Forbidden origin" }, 403, originHeaders);
  }

  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ ok: false, error: "Automated traffic is excluded" }, 403, originHeaders);
  }

  const ip = (request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "anon")
    .split(",")[0]
    .trim();
  const nowIso = new Date().toISOString();
  const utcDate = nowIso.slice(0, 10);
  const salt = String(env.PORTAL_VIEW_SALT || env.EXPORT_SECRET || env.ADMIN_KEY || "amaes-portal-rating-salt");
  const ipHash = (await hashOwnerToken(`${ip}|${utcDate}|${salt}`)).slice(0, 24);

  const rl = checkRateLimit("portal_site_rating", ipHash, 5, 3_600_000);
  if (!rl.allowed) {
    return new Response(JSON.stringify({ ok: false, error: "Too many rating attempts. Please try again later." }), {
      status: 429,
      headers: {
        ...originHeaders,
        "Content-Type": "application/json",
        "Retry-After": String(rl.retryAfterSeconds || 60)
      }
    });
  }

  const parsed = await readBoundedJson(request, 4096);
  if (parsed.tooLarge) {
    return jsonResponse({ ok: false, error: "Rating payload is too large" }, 413, originHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ ok: false, error: "Invalid JSON request" }, 400, originHeaders);
  }

  const score = parsed.payload.score;
  if (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5) {
    return jsonResponse({ ok: false, error: "Score must be an integer between 1 and 5" }, 400, originHeaders);
  }

  let cleanFeedback = "";
  if (typeof parsed.payload.feedback === "string" && parsed.payload.feedback.trim()) {
    const fbCheck = sanitizeCommunityText(parsed.payload.feedback, {
      minLen: 0,
      maxLen: 300,
      fieldName: "Feedback",
      allowEmpty: true
    });
    if (fbCheck.ok && fbCheck.value) {
      cleanFeedback = fbCheck.value;
    }
  }
  const rawPagePath = typeof parsed.payload.pagePath === "string" ? parsed.payload.pagePath.trim().slice(0, 120) : "/";
  const safePagePath = rawPagePath.startsWith("/") ? rawPagePath : "/";

  if (String(env.TURNSTILE_SECRET_KEY || "").trim()) {
    const tsToken = typeof parsed.payload.turnstileToken === "string" ? parsed.payload.turnstileToken.trim() : "";
    if (!tsToken) {
      return jsonResponse({ ok: false, requiresVerification: true, error: "Please complete the quick human check before rating." }, 401, originHeaders);
    }
    const verifyRes = await verifyTurnstileToken(tsToken, ip, env);
    if (!verifyRes.ok) {
      return jsonResponse({ ok: false, requiresVerification: true, error: verifyRes.error }, verifyRes.status, originHeaders);
    }
  }

  if (!env.DB) {
    return jsonResponse({ ok: false, error: "Site ratings are not configured" }, 503, originHeaders);
  }

  const starCol = `star_${score}`;
  try {
    await env.DB.prepare(
      `INSERT INTO portal_site_ratings (bucket, rating_count, rating_sum, ${starCol}, updated_at)
       VALUES ('global', 1, ?, 1, ?)
       ON CONFLICT(bucket)
       DO UPDATE SET
         rating_count = portal_site_ratings.rating_count + 1,
         rating_sum = portal_site_ratings.rating_sum + excluded.rating_sum,
         ${starCol} = portal_site_ratings.${starCol} + 1,
         updated_at = excluded.updated_at`
    ).bind(score, nowIso).run();
    invalidateIsolateReadCache(env, "ratings_summary");

    let feedbackSaved = false;
    if (cleanFeedback) {
      try {
        const msgId = `rate_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        await env.DB.prepare(
          `INSERT INTO maintainer_messages
           (id, token_hash, category, sender_label, contact_hint, page_path, message, guest_hash, status, reply_count, last_sender, last_message_at, reviewed_at, created_at, updated_at)
           VALUES (?, '', 'site_rating', ?, '', ?, ?, '', 'unread', 0, 'user', ?, NULL, ?, ?)`
        ).bind(
          msgId,
          `Site Rating (${score}/5)`,
          safePagePath,
          cleanFeedback,
          nowIso,
          nowIso,
          nowIso
        ).run();
        feedbackSaved = true;
      } catch (_) {}
    }

    const agg = await env.DB.prepare(
      "SELECT rating_count, rating_sum FROM portal_site_ratings WHERE bucket = 'global'"
    ).first();
    const count = Number(agg?.rating_count || 1);
    const sum = Number(agg?.rating_sum || score);
    const average = count > 0 ? Math.round((sum / count) * 100) / 100 : score;

    return jsonResponse({
      ok: true,
      count,
      average,
      ...(feedbackSaved ? { feedbackSaved: true } : {})
    }, 201, originHeaders);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Site ratings are temporarily unavailable" }, 503, originHeaders);
  }
}

async function handlePortalCourseUsefulness(request, env) {
  const allowedOrigin = getAllowedPortalOrigin(env);
  const originHeaders = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Vary": "Origin"
  };

  if (request.headers.get("Origin") !== allowedOrigin) {
    return jsonResponse({ ok: false, error: "Forbidden origin" }, 403, originHeaders);
  }

  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ ok: false, error: "Automated traffic is excluded" }, 403, originHeaders);
  }

  const ip = (request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "anon")
    .split(",")[0]
    .trim();
  const nowIso = new Date().toISOString();
  const utcDate = nowIso.slice(0, 10);
  const salt = String(env.PORTAL_VIEW_SALT || env.EXPORT_SECRET || env.ADMIN_KEY || "amaes-portal-rating-salt");
  const ipHash = (await hashOwnerToken(`${ip}|${utcDate}|${salt}`)).slice(0, 24);

  const rl = checkRateLimit("portal_course_usefulness", ipHash, 20, 3_600_000);
  if (!rl.allowed) {
    return new Response(JSON.stringify({ ok: false, error: "Too many feedback submissions. Please try again later." }), {
      status: 429,
      headers: {
        ...originHeaders,
        "Content-Type": "application/json",
        "Retry-After": String(rl.retryAfterSeconds || 60)
      }
    });
  }

  const parsed = await readBoundedJson(request, 4096);
  if (parsed.tooLarge) {
    return jsonResponse({ ok: false, error: "Feedback payload is too large" }, 413, originHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ ok: false, error: "Invalid JSON request" }, 400, originHeaders);
  }

  const rawCode = typeof parsed.payload.subjectCode === "string"
    ? parsed.payload.subjectCode.trim().toUpperCase()
    : "";
  const isValidCode = rawCode === "UNCATEGORIZED" || PORTAL_SUBJECT_CODE_RE.test(rawCode);
  if (!rawCode || !isValidCode) {
    return jsonResponse({ ok: false, error: "Valid subjectCode is required" }, 400, originHeaders);
  }

  if (typeof parsed.payload.useful !== "boolean") {
    return jsonResponse({ ok: false, error: "useful must be a boolean" }, 400, originHeaders);
  }
  const useful = parsed.payload.useful;

  if (!env.DB) {
    return jsonResponse({ ok: false, error: "Course usefulness feedback is not configured" }, 503, originHeaders);
  }

  const yesInc = useful ? 1 : 0;
  const noInc = useful ? 0 : 1;
  try {
    await env.DB.prepare(
      `INSERT INTO portal_course_usefulness (subject_code, useful_yes, useful_no, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(subject_code)
       DO UPDATE SET
         useful_yes = portal_course_usefulness.useful_yes + excluded.useful_yes,
         useful_no = portal_course_usefulness.useful_no + excluded.useful_no,
         updated_at = excluded.updated_at`
    ).bind(rawCode, yesInc, noInc, nowIso).run();
    invalidateIsolateReadCache(env, "ratings_summary");

    const row = await env.DB.prepare(
      "SELECT useful_yes, useful_no FROM portal_course_usefulness WHERE subject_code = ?"
    ).bind(rawCode).first();

    return jsonResponse({
      ok: true,
      subjectCode: rawCode,
      yes: Number(row?.useful_yes || yesInc),
      no: Number(row?.useful_no || noInc)
    }, 201, originHeaders);
  } catch (_) {
    return jsonResponse({ ok: false, error: "Course usefulness feedback is temporarily unavailable" }, 503, originHeaders);
  }
}

async function handlePortalRatingsSummary(env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Portal ratings summary is not configured" }, 503, corsHeaders);
  }
  const cachedSummary = getIsolateReadCache(env, "ratings_summary", 60_000);
  if (cachedSummary) {
    return new Response(cachedSummary, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  }
  try {
    const siteRow = await env.DB.prepare(
      "SELECT rating_count, rating_sum, star_1, star_2, star_3, star_4, star_5, updated_at FROM portal_site_ratings WHERE bucket = 'global'"
    ).first();
    const courseRes = await env.DB.prepare(
      "SELECT subject_code, useful_yes, useful_no, updated_at FROM portal_course_usefulness ORDER BY subject_code ASC"
    ).all();

    const count = Number(siteRow?.rating_count || 0);
    const sum = Number(siteRow?.rating_sum || 0);
    const courses = {};
    for (const row of (Array.isArray(courseRes?.results) ? courseRes.results : [])) {
      const code = String(row.subject_code || "").trim().toUpperCase();
      if (!code) continue;
      courses[code] = {
        yes: Number(row.useful_yes || 0),
        no: Number(row.useful_no || 0)
      };
    }

    const summaryBody = JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      siteRating: {
        count,
        average: count > 0 ? Math.round((sum / count) * 100) / 100 : null,
        breakdown: {
          1: Number(siteRow?.star_1 || 0),
          2: Number(siteRow?.star_2 || 0),
          3: Number(siteRow?.star_3 || 0),
          4: Number(siteRow?.star_4 || 0),
          5: Number(siteRow?.star_5 || 0)
        }
      },
      courses
    });
    setIsolateReadCache(env, "ratings_summary", summaryBody);
    return new Response(summaryBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "Portal ratings summary is temporarily unavailable" }, 503, corsHeaders);
  }
}

const COMMUNITY_GUEST_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const COMMUNITY_MAX_COMMENT_DEPTH = 6;
const COMMUNITY_FLAG_HIDE_THRESHOLD = 3;
const DAILY_D1_WRITE_SOFT_CAP_DEFAULT = 70_000; // 70% of Cloudflare D1's 100,000 free writes/day
const COMMUNITY_MEDIA_MAX_BYTES = 135_000; // ~132 KB hard ceiling for client-compressed WebP
const COMMUNITY_MEDIA_GLOBAL_CAP_BYTES = 300 * 1024 * 1024; // 300 MiB D1 media cap (never GitHub)
const COMMUNITY_MEDIA_RETENTION_DAYS = 120; // Auto-purge media rows after 120 days
const COMMUNITY_IMAGE_ALLOWED_MIMES = new Set(["image/webp", "image/jpeg", "image/png"]);
const COMMUNITY_ALLOWED_FLAIRS = new Set([
  "Megathread",
  "Discussion",
  "Question",
  "Study Tip",
  "Exam Alert",
  "Bug Report",
  "Feature Idea",
  "Answer Key",
  "Review",
  "Course Review",
  "Grade 11",
  "Grade 12",
  "STEM",
  "ABM",
  "HUMSS",
  "GAS",
  "TVL"
]);
const COMMUNITY_GIF_ALLOWED_HOSTS = new Set([
  "static.klipy.com",
  "media.klipy.com",
  "media.giphy.com",
  "media0.giphy.com",
  "media1.giphy.com",
  "media2.giphy.com",
  "media3.giphy.com",
  "media4.giphy.com",
  "i.giphy.com"
]);
const SUBMISSION_MAX_ATTACHMENTS = 5;
const SUBMISSION_MAX_FILE_BYTES = 1_572_864; // 1.5 MiB per file
const SUBMISSION_MAX_TOTAL_FILE_BYTES = 1_887_436; // 1.8 MiB total per submission
const SUBMISSION_CHUNK_BINARY_BYTES = 350_000; // ~467 KB base64 per D1 row (safe below 1 MB D1 limit)
const SUBMISSION_GLOBAL_INBOX_CAP_BYTES = 250 * 1024 * 1024; // 250 MiB circuit breaker (5% of 5 GB D1 free tier)
const SUBMISSION_ALLOWED_MIMES = new Set(["image/webp", "image/jpeg", "image/png", "application/pdf"]);
const SUBMISSION_ALLOWED_LEVELS = new Set(["college", "shs11", "shs12"]);
const SUBMISSION_ALLOWED_FORMATS = new Set(["moodle_html_parsed", "text_paste", "docx_text", "file_upload", "mixed"]);
const COMMUNITY_NICK_ADJECTIVES = [
  "Abala", "Alerto", "Aligaga", "Antok", "Astig", "Bagets", "Bibo", "Bida",
  "Bigatin", "Bongga", "Busog", "Charot", "Chika", "Chill", "Dalisay", "Dasurv",
  "Diskarte", "EdiWow", "Forda", "Galing", "Ganado", "Gising", "Goods", "Gutom",
  "Handa", "Hataw", "Hirit", "Jolly", "Kabado", "Kalma", "Kaya", "Kikay",
  "Kilig", "Kulit", "Kuwela", "Laban", "Lakas", "Lamig", "Laro", "Legit",
  "Likas", "Lodi", "Lutang", "Mabait", "Mabilis", "Mabisa", "Mabuhay", "Magaling",
  "Magiting", "Mahinahon", "Mahusay", "Mainit", "Maingat", "Malakas", "Malamig", "Malaya",
  "Maliksi", "Malinaw", "Masaya", "Masigla", "Masipag", "Matalas", "Matalino", "Matapang",
  "Matatag", "Matibay", "Matinik", "Matulin", "Ngiti", "Panalo", "Pasado", "Petmalu",
  "Pino", "Polido", "Presko", "Puyat", "Rakista", "Sabaw", "Sakto", "SanaAll",
  "Seryoso", "Sigla", "Sigurado", "Siklab", "Simple", "Sipag", "Solid", "Solido",
  "Subok", "Sulit", "Super", "Swabe", "Swerte", "Tahimik", "Tapang", "Tapat",
  "Tunay", "Wagi", "Wais", "Werpa"
];
const COMMUNITY_NICK_NOUNS = [
  "Aspin", "Bantay", "Blackie", "Bogart", "Brownie", "Bruno", "Choco", "Cookie",
  "Kuting", "Max", "Mingming", "Mocha", "Muning", "Oreo", "Princess", "Puspin",
  "Puti", "Snowy", "Tagpi", "Toby",
  "Ate", "Bebe", "Besh", "Beshy", "Boss", "Bossing", "Bunso", "Dodong",
  "Idol", "Inday", "JunJun", "Kabayan", "Kapatid", "Kosa", "Kuya", "Mamshie",
  "Mare", "Marites", "Master", "Nene", "Ninang", "Ninong", "Pare", "Tita",
  "Tito", "Toto", "Totoy", "Tropa",
  "Agila", "Alitaptap", "Amihan", "BaboyRamo", "Bakunawa", "Bangus", "Butanding", "Diwata",
  "Dugong", "Habagat", "Haribon", "Kagwang", "Kalabaw", "Kalapati", "Kambing", "Lawin",
  "Maya", "Musang", "Palaka", "Paruparo", "Pawikan", "Pilandok", "Sampaguita", "Tamaraw",
  "Tarsier", "Tuko",
  "Adobo", "ArrozCaldo", "Balut", "Bananacue", "Bibingka", "Biko", "Buko", "Bulalo",
  "Camote", "Champorado", "Chicharon", "Empanada", "Ensaymada", "Fishball", "HaloHalo", "Isaw",
  "Kaldereta", "Kape", "KareKare", "Kikiam", "KwekKwek", "Laing", "Lechon", "Lomi",
  "Longganisa", "Lumpia", "Maja", "Mami", "Palabok", "Pancit", "Pandesal", "Pares",
  "Puto", "Sago", "Sardinas", "Sinigang", "Siomai", "Siopao", "Sisig", "Suman",
  "Taho", "Tapsilog", "Tinola", "Tocino", "Turon", "Ube",
  "BahayKubo", "Balisong", "Bangka", "Barong", "Jeepney", "Kalesa", "Kariton", "Kuliglig",
  "Parol", "Pedicab", "SariSari", "Tambay", "Traysikel", "Tsinelas", "Vinta"
];
// Keep legacy English & earlier handles valid for existing sessions and previously locked posts
const LEGACY_COMMUNITY_NICK_ADJECTIVES = [
  "Bright", "Calm", "Clever", "Crisp", "Keen", "Kind", "Lucid", "Nimble",
  "Quick", "Quiet", "Sharp", "Steady", "Swift", "Vivid", "Warm", "Wise"
];
const LEGACY_COMMUNITY_NICK_NOUNS = [
  "Badger", "Bear", "Crane", "Falcon", "Finch", "Fox", "Hawk", "Heron",
  "Koala", "Lynx", "Otter", "Owl", "Panda", "Robin", "Tiger", "Wolf", "Whitey"
];
const COMMUNITY_NICK_RE = new RegExp(
  `^(?:(?:${COMMUNITY_NICK_ADJECTIVES.join("|")})(?:${COMMUNITY_NICK_NOUNS.join("|")})|(?:${LEGACY_COMMUNITY_NICK_ADJECTIVES.join("|")})(?:${LEGACY_COMMUNITY_NICK_NOUNS.join("|")}))-\\d{4}$`
);
const COMMUNITY_EXTERNAL_URL_RE = /(?:https?:\/\/|www\.|t\.me\/|bit\.ly\/|tinyurl\.com\/|discord\.gg\/|discord\.com\/invite\/)/i;
const COMMUNITY_HTML_TAG_RE = /<\/?[a-z][^>]*>/i;
const COMMUNITY_BANNED_BRAND_RE = new RegExp(
  [
    ["ama", "uoed"].join(""),
    ["jenny", "sonline"].join(""),
    "jenny['\\u2019]?\\s*s\\s*online",
    ["blog", "spot"].join(""),
    ["docs\\.google\\.com", "spreadsheets"].join("/"),
    ["source", "Url"].join(""),
    ["sc", "rap(?:e|ed|es|ing|er|ers)"].join(""),
    ["web[-_ ]?sc", "rap"].join(""),
    ["auto[-_ ]?sc", "rap"].join("")
  ].join("|"),
  "i"
);
const COMMUNITY_UUID_RE = /^[a-zA-Z0-9_-]{12,128}$/;

function getCommunityCorsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": getAllowedPortalOrigin(env),
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-AMAES-Guest-Session, X-AMAES-Ticket-Token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function getAdminCommunityCorsHeaders(request, env) {
  const base = {
    "Cache-Control": "no-store",
    "Vary": "Origin"
  };
  const origin = String(request.headers.get("Origin") || "").trim();
  const allowedOrigin = getAllowedPortalOrigin(env);
  const allowLocal = String(env.ALLOW_LOCAL_TURNSTILE || "") === "true" &&
    /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
  if (origin && (origin === allowedOrigin || allowLocal)) {
    return {
      ...base,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "600"
    };
  }
  return base;
}

const safetyStateByDb = new WeakMap();
const isolateReadCacheByDb = new WeakMap();

function isolateCacheScope(env) {
  const db = env && env.DB;
  return db && (typeof db === "object" || typeof db === "function") ? db : null;
}

function getIsolateReadCache(env, key, ttlMs) {
  const db = isolateCacheScope(env);
  if (!db) return null;
  const bucket = isolateReadCacheByDb.get(db);
  const hit = bucket && bucket.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) return hit.body;
  return null;
}

function setIsolateReadCache(env, key, body) {
  const db = isolateCacheScope(env);
  if (!db) return;
  let bucket = isolateReadCacheByDb.get(db);
  if (!bucket) {
    bucket = new Map();
    isolateReadCacheByDb.set(db, bucket);
  }
  if (bucket.size > 300) bucket.clear();
  bucket.set(key, { ts: Date.now(), body });
}

function invalidateIsolateReadCache(env, prefix) {
  const db = isolateCacheScope(env);
  if (!db) return;
  const bucket = isolateReadCacheByDb.get(db);
  if (!bucket) return;
  if (!prefix) { bucket.clear(); return; }
  for (const k of Array.from(bucket.keys())) {
    if (k.startsWith(prefix)) bucket.delete(k);
  }
}

function getUtcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function getDailyWriteSoftCap(env) {
  const parsed = Number(env && env.DAILY_D1_WRITE_SOFT_CAP);
  if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed);
  return DAILY_D1_WRITE_SOFT_CAP_DEFAULT;
}

function invalidateCommunitySafetyCache(env) {
  invalidateIsolateReadCache(env, "public_");
  invalidateIsolateReadCache(env, "community_");
  if (env && env.DB && (typeof env.DB === "object" || typeof env.DB === "function")) {
    safetyStateByDb.delete(env.DB);
  }
}

async function getCommunitySafetyState(env, { bypassCache = false } = {}) {
  const day = getUtcDayKey();
  const dailyWriteCap = getDailyWriteSoftCap(env);
  const envPaused = String(env && env.COMMUNITY_READ_ONLY || "").trim() === "true" ||
    String(env && env.COMMUNITY_READ_ONLY || "").trim() === "1";
  const envPreApprove = String(env && env.REQUIRE_IMAGE_PRE_APPROVAL || "").trim() === "true" ||
    String(env && env.REQUIRE_IMAGE_PRE_APPROVAL || "").trim() === "1";

  let cached = null;
  if (env && env.DB && (typeof env.DB === "object" || typeof env.DB === "function")) {
    cached = safetyStateByDb.get(env.DB) || null;
  }

  const now = Date.now();
  if (!bypassCache && cached && cached.day === day && now - cached.fetchedAt < 15_000) {
    const dailyWrites = cached.dbWrites + cached.pendingDelta;
    const autoPaused = dailyWrites >= dailyWriteCap;
    const manualPaused = envPaused || cached.manualPaused;
    return {
      day,
      communityReadOnly: manualPaused || autoPaused,
      manualPaused,
      autoPaused,
      requireImagePreApproval: envPreApprove || cached.requireImagePreApproval,
      pauseReason: manualPaused
        ? (cached.pauseReason || "Community posting is temporarily paused by the maintainer.")
        : (autoPaused ? "Daily free-tier safety limit reached; community posting resets at 00:00 UTC." : ""),
      dailyWrites,
      dailyWriteCap
    };
  }

  let manualPaused = envPaused;
  let requireImagePreApproval = envPreApprove;
  let pauseReason = "";
  let dbWrites = cached && cached.day === day ? cached.dbWrites : 0;
  const pendingDelta = cached && cached.day === day ? cached.pendingDelta : 0;

  if (env && env.DB) {
    try {
      const flagRows = await env.DB.prepare(
        "SELECT key, value FROM feature_flags WHERE key IN ('communityReadOnly', 'communityPauseReason', 'requireImagePreApproval')"
      ).all();
      for (const r of flagRows?.results || []) {
        if (r.key === "communityReadOnly") {
          manualPaused = envPaused || r.value === "1" || r.value === "true";
        } else if (r.key === "requireImagePreApproval") {
          requireImagePreApproval = envPreApprove || r.value === "1" || r.value === "true";
        } else if (r.key === "communityPauseReason" && typeof r.value === "string") {
          pauseReason = r.value.trim().slice(0, 200);
        }
      }
    } catch (_) {}

    try {
      const counterRow = await env.DB.prepare(
        "SELECT writes FROM relay_daily_counters WHERE day = ?"
      ).bind(day).first();
      if (counterRow && Number.isFinite(Number(counterRow.writes))) {
        dbWrites = Math.max(0, Number(counterRow.writes));
      }
    } catch (_) {}

    safetyStateByDb.set(env.DB, {
      day,
      fetchedAt: now,
      manualPaused,
      requireImagePreApproval,
      pauseReason,
      dbWrites,
      pendingDelta
    });
  }

  const dailyWrites = dbWrites + pendingDelta;
  const autoPaused = dailyWrites >= dailyWriteCap;
  return {
    day,
    communityReadOnly: manualPaused || autoPaused,
    manualPaused,
    autoPaused,
    requireImagePreApproval,
    pauseReason: manualPaused
      ? (pauseReason || "Community posting is temporarily paused by the maintainer.")
      : (autoPaused ? "Daily free-tier safety limit reached; community posting resets at 00:00 UTC." : ""),
    dailyWrites,
    dailyWriteCap
  };
}

async function trackDailyWrite(env, delta = 1) {
  invalidateIsolateReadCache(env, "community_");
  if (!env || !env.DB || !Number.isFinite(delta) || delta <= 0) return;
  const day = getUtcDayKey();
  const dailyWriteCap = getDailyWriteSoftCap(env);
  const flushEvery = Math.max(1, Number(env.DAILY_D1_WRITE_FLUSH_EVERY || 10) || 10);
  let state = safetyStateByDb.get(env.DB);
  if (!state || state.day !== day) {
    state = { day, fetchedAt: 0, manualPaused: false, pauseReason: "", dbWrites: 0, pendingDelta: 0 };
    safetyStateByDb.set(env.DB, state);
  }
  state.pendingDelta += delta;
  const shouldFlush =
    state.pendingDelta >= flushEvery ||
    (state.dbWrites + state.pendingDelta) >= Math.max(1, dailyWriteCap - 50);
  if (!shouldFlush) return;

  const toFlush = state.pendingDelta;
  state.pendingDelta = 0;
  try {
    await env.DB.prepare(
      `INSERT INTO relay_daily_counters (day, writes, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET
         writes = relay_daily_counters.writes + excluded.writes,
         updated_at = excluded.updated_at`
    ).bind(day, toFlush, new Date().toISOString()).run();
    state.dbWrites += toFlush;
  } catch (_) {
    state.dbWrites += toFlush;
  }
}

async function requireCommunityWritable(env, corsHeaders) {
  const safety = await getCommunitySafetyState(env);
  if (safety.communityReadOnly) {
    return jsonResponse({
      error: safety.pauseReason || "Community posting is temporarily paused — browsing all course answers still works 100%.",
      communityReadOnly: true,
      autoPaused: safety.autoPaused,
      manualPaused: safety.manualPaused
    }, 503, corsHeaders);
  }
  return null;
}

const COMMUNITY_BLOCKED_IMAGE_EXT_RE = /\.(?:svgz?|html?|xhtml|php|aspx?|jsp|js|mjs|cjs|css|xml|json|txt|exe|msi|dmg|zip|rar|7z|pdf)$/i;
const COMMUNITY_SHORTENER_HOSTS = new Set([
  "bit.ly", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "rb.gy", "is.gd", "cutt.ly", "shorturl.at", "grabify.link", "iplogger.org", "iplogger.com", "2no.co"
]);

function sanitizeThreadTitleAndFlair(rawTitle, rawFlair, { isReply = false, isMaintainer = false } = {}) {
  if (isReply) {
    return { ok: true, title: "", flair: "" };
  }
  const cleanTitle = sanitizeCommunityText(rawTitle, {
    minLen: 0,
    maxLen: 100,
    fieldName: "Thread title",
    allowEmpty: true
  });
  if (!cleanTitle.ok) return cleanTitle;

  const trimmedFlair = typeof rawFlair === "string" ? rawFlair.trim() : "";
  if (!trimmedFlair) {
    return { ok: true, title: cleanTitle.value, flair: "" };
  }
  if (!COMMUNITY_ALLOWED_FLAIRS.has(trimmedFlair)) {
    return { ok: false, error: "Unsupported topic flair" };
  }
  if (trimmedFlair === "Megathread" && !isMaintainer) {
    return { ok: false, error: "Megathread flair is reserved for official maintainer threads" };
  }
  return { ok: true, title: cleanTitle.value, flair: trimmedFlair };
}

function isSafeExternalImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 500) return false;
  if (COMMUNITY_BANNED_BRAND_RE.test(trimmed)) return false;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (COMMUNITY_SHORTENER_HOSTS.has(host)) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) return false;
  if (COMMUNITY_BLOCKED_IMAGE_EXT_RE.test(parsed.pathname || "")) return false;
  return true;
}

function isSafeGifUrl(rawUrl) {
  if (!isSafeExternalImageUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return COMMUNITY_GIF_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

async function validateAndPrepareCommentMedia(rawMedia, { autoApprove = false, env, request, guestHash }) {
  if (rawMedia === undefined || rawMedia === null) {
    return { ok: true, media: null };
  }
  if (typeof rawMedia !== "object" || Array.isArray(rawMedia)) {
    return { ok: false, status: 400, error: "Invalid media attachment payload" };
  }

  const type = String(rawMedia.type || "").trim().toLowerCase();
  const alt = String(rawMedia.alt || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, 120);
  if (alt && (COMMUNITY_HTML_TAG_RE.test(alt) || COMMUNITY_BANNED_BRAND_RE.test(alt))) {
    return { ok: false, status: 400, error: "Invalid media caption" };
  }
  const width = Math.min(4096, Math.max(0, Math.floor(Number(rawMedia.width) || 0)));
  const height = Math.min(4096, Math.max(0, Math.floor(Number(rawMedia.height) || 0)));

  if (type === "gif") {
    const url = String(rawMedia.url || "").trim();
    if (!isSafeGifUrl(url)) {
      return { ok: false, status: 400, error: "GIFs must be selected from the built-in safe GIF picker." };
    }
    return {
      ok: true,
      media: {
        type: "gif",
        url,
        mediaId: "",
        status: "approved",
        alt,
        width,
        height,
        uploadRecord: null
      }
    };
  }

  if (type === "image_link") {
    const url = String(rawMedia.url || "").trim();
    if (!isSafeExternalImageUrl(url)) {
      return { ok: false, status: 400, error: "Image link must be a valid public HTTPS image URL." };
    }
    const status = autoApprove === "approved"
      ? "approved"
      : (autoApprove === "unreviewed" ? "unreviewed" : "pending");
    return {
      ok: true,
      media: {
        type: "image_link",
        url,
        mediaId: "",
        status,
        alt,
        width,
        height,
        uploadRecord: null
      }
    };
  }

  if (type === "image_upload") {
    const mimeType = String(rawMedia.mimeType || "image/webp").trim().toLowerCase();
    if (!COMMUNITY_IMAGE_ALLOWED_MIMES.has(mimeType)) {
      return { ok: false, status: 400, error: "Only WebP, PNG, or JPEG static images are accepted." };
    }
    const bytes = decodeBase64Strict(rawMedia.dataBase64);
    if (!bytes || bytes.length === 0) {
      return { ok: false, status: 400, error: "Uploaded image is empty or invalid." };
    }
    if (bytes.length > COMMUNITY_MEDIA_MAX_BYTES) {
      return { ok: false, status: 413, error: "Image exceeds the 120 KB optimized upload limit." };
    }
    if (!verifyAttachmentMagicBytes(bytes, mimeType)) {
      return { ok: false, status: 400, error: "Image file signature does not match its declared type." };
    }
    if (autoApprove !== "approved") {
      const ip = getRateLimitKey(request, "anon");
      const rlImg = checkRateLimit("community_img_day", `${guestHash}:${ip}`, 3, 24 * 60 * 60_000);
      if (!rlImg.allowed) {
        return { ok: false, status: 429, error: "Daily image upload limit reached (3 per day)." };
      }
    }
    const usageRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM community_media"
    ).first();
    const currentBytes = Number(usageRow?.total_bytes || 0);
    if (currentBytes + bytes.length > COMMUNITY_MEDIA_GLOBAL_CAP_BYTES) {
      return {
        ok: false,
        status: 503,
        error: "Image storage limit reached temporarily. You can still post text comments or GIFs."
      };
    }
    const mediaId = `m_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const status = autoApprove === "approved"
      ? "approved"
      : (autoApprove === "unreviewed" ? "unreviewed" : "pending");
    return {
      ok: true,
      media: {
        type: "image_upload",
        url: `/v1/media/${mediaId}`,
        mediaId,
        status,
        alt,
        width,
        height,
        uploadRecord: {
          id: mediaId,
          mimeType,
          sizeBytes: bytes.length,
          width,
          height,
          dataBase64: encodeBase64Bytes(bytes),
          status
        }
      }
    };
  }

  return { ok: false, status: 400, error: "Unsupported media attachment type" };
}

function formatPublicCommentMedia(row, { isOwn = false } = {}) {
  const mType = String(row.media_type || "").trim();
  const mStatus = String(row.media_status || "none").trim();
  if (!mType || mStatus === "none") return null;
  if ((mStatus === "approved" || mStatus === "unreviewed") && row.media_url) {
    return {
      type: mType,
      url: row.media_url,
      alt: row.media_alt || "",
      width: Number(row.media_width || 0),
      height: Number(row.media_height || 0),
      status: mStatus
    };
  }
  if (mStatus === "pending") {
    return {
      type: mType,
      status: "pending"
    };
  }
  if (mStatus === "expired") {
    return {
      type: mType,
      status: "expired"
    };
  }
  if (isOwn && mStatus === "rejected") {
    return {
      type: mType,
      status: "rejected"
    };
  }
  return null;
}

async function handleGetPublicMedia(request, env, mediaId) {
  if (!env.DB) return new Response("Not found", { status: 404 });
  try {
    const row = await env.DB.prepare(
      "SELECT id, mime_type, data_base64, status FROM community_media WHERE id = ?"
    ).bind(mediaId).first();
    if (!row || (row.status !== "approved" && row.status !== "unreviewed")) {
      return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const bytes = decodeBase64Strict(row.data_base64);
    if (!bytes || !verifyAttachmentMagicBytes(bytes, row.mime_type)) {
      return new Response("Not found", { status: 404 });
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": row.mime_type,
        "Cache-Control": row.status === "approved" ? "public, max-age=86400" : "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Access-Control-Allow-Origin": "*"
      }
    });
  } catch (_) {
    return new Response("Unavailable", { status: 503 });
  }
}

const ogJsonCache = new Map();

async function fetchCachedPortalJson(url, ttlMs = 30 * 60_000) {
  const now = Date.now();
  const cached = ogJsonCache.get(url);
  if (cached && now - cached.at < ttlMs) return cached.data;
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) return cached ? cached.data : null;
    const data = await res.json();
    ogJsonCache.set(url, { at: now, data });
    return data;
  } catch (_) {
    return cached ? cached.data : null;
  }
}

async function handleDynamicOgImage(request, env) {
  const isHead = request.method === "HEAD";
  const cache = typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(request.url, { method: "GET" });
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        return isHead ? new Response(null, { status: hit.status, headers: hit.headers }) : hit;
      }
    } catch (_) {}
  }

  const url = new URL(request.url);
  const courseParam = String(url.searchParams.get("course") || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 24);
  const programParam = String(url.searchParams.get("program") || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 48);
  const pageParam = String(url.searchParams.get("page") || "home").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 24);

  const portalBase = getAllowedPortalOrigin(env).replace(/\/+$/, "");
  const manifest = await fetchCachedPortalJson(`${portalBase}/data/manifest.json`);
  const totals = manifest && manifest.totals ? manifest.totals : {};
  const coursesCount = Number(totals.courses || 134).toLocaleString("en-US");
  const verifiedCount = Number(totals.verifiedAnswers || 11430).toLocaleString("en-US");
  const allQuestionsCount = (
    Number(totals.globalTotalEntries || totals.totalEntries || 35870) +
    Number(totals.unansweredKnownWrongEntries || 0)
  ).toLocaleString("en-US");

  let spec = {
    kicker: "FREE STUDY ARCHIVE  ·  BROWSER EXTENSION",
    badge: "",
    title: "AMAES Toolkit",
    subtitle: "Verified quiz answers, searchable course archive, and student discussions for AMAOEd & AMAES Moodle.",
    pills: [`${coursesCount} Courses`, `${verifiedCount} Verified`, "Zero Login", "Chrome & Firefox"]
  };

  if (courseParam) {
    if (courseParam === "UNCATEGORIZED") {
      const uncatEntries = Number(manifest?.uncategorized?.totalEntries || totals.uncategorizedEntries || 7233).toLocaleString("en-US");
      spec = {
        kicker: "COURSE ARCHIVE  ·  UNCATEGORIZED BANK",
        badge: "ARCHIVE",
        title: "Uncategorized Study Archive",
        subtitle: "Browse additional student-contributed quiz items and study guide entries awaiting course classification.",
        pills: [`${uncatEntries} Entries`, "Instant Search", "1-Click Copy", "Free Access"]
      };
    } else {
      const coursesList = Array.isArray(manifest?.courses) ? manifest.courses : [];
      const found = coursesList.find((c) => String(c.code || "").toUpperCase() === courseParam);
      if (found) {
        const deptMap = {
          it: "INFORMATION TECHNOLOGY",
          cs: "COMPUTER SCIENCE",
          ge: "GENERAL EDUCATION",
          math: "MATH & SCIENCES",
          other: "COURSE ARCHIVE"
        };
        const deptLabel = deptMap[String(found.dept || "other").toLowerCase()] || "COURSE ARCHIVE";
        const vCnt = Number(found.verifiedCount || 0).toLocaleString("en-US");
        const tCnt = Number(found.totalEntries || 0).toLocaleString("en-US");
        spec = {
          kicker: `${deptLabel}  ·  ANSWERS & DISCUSSION`,
          badge: found.code,
          title: found.title || found.code,
          subtitle: `Search verified quiz answers, copy responses in 1 click, and join the ${found.code} course discussion.`,
          pills: [`${vCnt} Verified`, `${tCnt} Total Items`, "Course Discussion", "Free Access"]
        };
      } else {
        spec = {
          kicker: "COURSE ARCHIVE  ·  ANSWERS & DISCUSSION",
          badge: "COURSES",
          title: "Course Answers & Discussions",
          subtitle: "Browse verified quiz answers, search questions by keyword, and join per-subject student threads.",
          pills: [`${coursesCount} Courses`, `${verifiedCount} Verified`, "Course Discussions"]
        };
      }
    }
  } else if (programParam) {
    const programsData = await fetchCachedPortalJson(`${portalBase}/data/programs.json`);
    const programsList = Array.isArray(programsData?.programs) ? programsData.programs : [];
    const prog = programsList.find((p) => String(p.slug || "").toLowerCase() === programParam);
    if (prog) {
      spec = {
        kicker: "ACADEMIC PROGRAM  ·  COURSE TRACK",
        badge: String(prog.shortName || prog.slug || "PROGRAM").toUpperCase().slice(0, 14),
        title: prog.name || "Academic Program",
        subtitle: prog.description || "Browse verified quiz answers and study discussions grouped for this degree track.",
        pills: [`${coursesCount} Portal Courses`, `${verifiedCount} Verified`, "Free Access"]
      };
    }
  } else if (pageParam === "shs") {
    const shsData = await fetchCachedPortalJson(`${portalBase}/data/shs-catalog.json`);
    const subjCount = Array.isArray(shsData?.subjects) ? shsData.subjects.length : 53;
    spec = {
      kicker: "AMA SENIOR HIGH SCHOOL  ·  GRADE 11 & 12",
      badge: "SHS",
      title: "Senior High School — Grade 11 & 12",
      subtitle: "Explore shared subjects across STEM, ABM, HUMSS, GAS, TVL-ICT, TVL-HE, Arts & Design, and Sports tracks.",
      pills: [`${subjCount} SHS Subjects`, "Grade 11", "Grade 12", "Request & Contribute"]
    };
  } else if (pageParam === "courses") {
    spec = {
      kicker: "COURSE DIRECTORY  ·  VERIFIED ANSWER BANK",
      badge: `${coursesCount} COURSES`,
      title: "All Course Answers & Discussions",
      subtitle: "Browse every synced AMAOEd & AMAES subject by code, title, department, or program with instant filtering.",
      pills: [`${verifiedCount} Verified`, `${allQuestionsCount} Questions`, "Course Discussions"]
    };
  } else if (pageParam === "programs") {
    spec = {
      kicker: "COLLEGE TRACKS  ·  SENIOR HIGH SCHOOL",
      badge: "PROGRAMS",
      title: "Academic Programs & SHS Strands",
      subtitle: "Find subjects grouped by BSIT, BSCS, Engineering, Business, General Education, and Grade 11 & 12 tracks.",
      pills: ["BSIT & BSCS", "Engineering & Business", "Grade 11 & 12", "Free Access"]
    };
  } else if (pageParam === "forum") {
    let totalComments = 0;
    let openRequests = 0;
    if (env.DB) {
      try {
        const cRow = await env.DB.prepare(
          `SELECT
            (SELECT COUNT(*) FROM community_comments WHERE status = 'active') AS c_cnt,
            (SELECT COUNT(*) FROM course_requests WHERE status = 'open') AS r_cnt`
        ).first();
        totalComments = Number(cRow?.c_cnt || 0);
        openRequests = Number(cRow?.r_cnt || 0);
      } catch (_) {}
    }
    spec = {
      kicker: "COMMUNITY HUB  ·  FORUM & CONTRIBUTIONS",
      badge: "FORUM",
      title: "Forum, Requests & Contribute",
      subtitle: "Join General, Help & Feedback, and Senior High megathreads, upvote missing subjects, or contribute answers.",
      pills: [
        totalComments > 0 ? `${totalComments.toLocaleString("en-US")} Posts` : "Pinned Megathreads",
        openRequests > 0 ? `${openRequests.toLocaleString("en-US")} Open Requests` : "Course Requests",
        "Contribute Answers",
        "GIF & Images"
      ]
    };
  } else if (pageParam === "search") {
    spec = {
      kicker: "INSTANT FULL-ARCHIVE LOOKUP",
      badge: "SEARCH",
      title: "Search All Questions",
      subtitle: "Search across verified answers, study guides, uncategorized items, and known-wrong options in milliseconds.",
      pills: [`${allQuestionsCount} Questions`, `${verifiedCount} Verified`, "Mobile Friendly"]
    };
  } else if (pageParam === "install") {
    spec = {
      kicker: "3-STEP SETUP  ·  CHROME, EDGE, BRAVE & FIREFOX",
      badge: `v${getLatestVersion(env)}`,
      title: "Get AMAES Toolkit Extension",
      subtitle: "Highlight verified quiz answers automatically on AMAOEd and AMAES Moodle — free, open-source, zero login.",
      pills: ["60-Second Setup", "Never Auto-Submits", "Chrome & Firefox"]
    };
  } else if (pageParam === "dashboard") {
    spec = {
      kicker: "LIVE METRICS  ·  SERVICE STATUS",
      badge: "STATUS",
      title: "Dashboard & Live Service Status",
      subtitle: "Check live relay health, synced database counts, 6-month portal traffic trends, and popular subjects.",
      pills: [`${coursesCount} Courses`, `${verifiedCount} Verified`, "Live Diagnostics"]
    };
  }

  try {
    const { renderDynamicOgPng } = await import("./og_renderer.js");
    const png = await renderDynamicOgPng(spec);
    const response = new Response(png, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(png.byteLength),
        "Cache-Control": "public, max-age=3600, s-maxage=86400",
        "X-Content-Type-Options": "nosniff",
        "Access-Control-Allow-Origin": "*"
      }
    });
    if (cache) {
      try { await cache.put(cacheKey, response.clone()); } catch (_) {}
    }
    return isHead ? new Response(null, { status: response.status, headers: response.headers }) : response;
  } catch (_) {
    return new Response("OG image unavailable", { status: 503 });
  }
}

async function handleGifProxy(request, env, mode) {
  const corsHeaders = getCommunityCorsHeaders(env);
  const ip = getRateLimitKey(request, "anon");
  const rl = checkRateLimit("gif_proxy_min", ip, 30, 60_000);
  if (!rl.allowed) {
    return jsonResponse({ error: "Too many GIF searches. Please wait a moment." }, 429, corsHeaders);
  }

  const klipyKey = getKlipyPublicAppKey(env);
  const giphyKey = String(env.GIPHY_API_KEY || "").trim();
  if (!klipyKey && !giphyKey) {
    return new Response(JSON.stringify({
      configured: false,
      provider: null,
      items: [],
      message: "GIF picker activates automatically once KLIPY_API_KEY or GIPHY_API_KEY is configured."
    }), {
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" }
    });
  }

  const url = new URL(request.url);
  const q = String(url.searchParams.get("q") || "").trim().slice(0, 64);
  const limit = Math.min(24, Math.max(6, parseInt(url.searchParams.get("limit") || "16", 10) || 16));

  try {
    let items = [];
    let provider = "";

    if (klipyKey) {
      provider = "klipy";
      const base = `https://api.klipy.com/api/v1/${encodeURIComponent(klipyKey)}/gifs`;
      const endpoint = mode === "search" && q
        ? `${base}/search?q=${encodeURIComponent(q)}&per_page=${limit}&content_filter=high`
        : `${base}/trending?per_page=${limit}&content_filter=high`;
      const res = await fetch(endpoint, { headers: { Accept: "application/json" } });
      if (!res.ok) return jsonResponse({ error: "GIF search temporarily unavailable" }, 502, corsHeaders);
      const data = await res.json();
      const rawList = Array.isArray(data?.data?.data) ? data.data.data : (Array.isArray(data?.data) ? data.data : []);
      for (const g of rawList) {
        const mf = g && (g.file || g.media_formats) || {};
        const fullUrl = mf?.sm?.gif?.url || mf?.md?.gif?.url || mf?.gif?.url || mf?.tinygif?.url || "";
        const previewUrl = mf?.xs?.gif?.url || mf?.sm?.gif?.url || mf?.tinygif?.url || fullUrl;
        const dims = mf?.sm?.gif?.dims || mf?.gif?.dims || mf?.tinygif?.dims || [0, 0];
        if (!isSafeGifUrl(fullUrl) || !isSafeGifUrl(previewUrl)) continue;
        items.push({
          id: String(g.id || g.slug || items.length),
          title: String(g.title || g.content_description || "GIF").slice(0, 100),
          url: fullUrl,
          previewUrl,
          width: Number(dims[0] || mf?.sm?.gif?.width || 0),
          height: Number(dims[1] || mf?.sm?.gif?.height || 0)
        });
      }
    } else if (giphyKey) {
      provider = "giphy";
      const endpoint = mode === "search" && q
        ? `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(giphyKey)}&q=${encodeURIComponent(q)}&limit=${limit}&rating=g&lang=en`
        : `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(giphyKey)}&limit=${limit}&rating=g`;
      const res = await fetch(endpoint, { headers: { Accept: "application/json" } });
      if (!res.ok) return jsonResponse({ error: "GIF search temporarily unavailable" }, 502, corsHeaders);
      const data = await res.json();
      const rawList = Array.isArray(data?.data) ? data.data : [];
      for (const g of rawList) {
        const imgs = g && g.images || {};
        const fullObj = imgs.fixed_height || imgs.downsized_medium || imgs.original || {};
        const prevObj = imgs.fixed_width_small || imgs.fixed_height_small || fullObj;
        const fullUrl = String(fullObj.url || "").split("?")[0];
        const previewUrl = String(prevObj.url || fullUrl).split("?")[0];
        if (!isSafeGifUrl(fullUrl) || !isSafeGifUrl(previewUrl)) continue;
        items.push({
          id: String(g.id || items.length),
          title: String(g.title || "GIF").slice(0, 100),
          url: fullUrl,
          previewUrl,
          width: Number(fullObj.width || 0),
          height: Number(fullObj.height || 0)
        });
      }
    }

    return new Response(JSON.stringify({ configured: true, provider, items }), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "GIF search temporarily unavailable" }, 502, corsHeaders);
  }
}

function getTurnstileSiteKey(env) {
  return String(env.TURNSTILE_SITE_KEY || "").trim();
}

function getKlipyPublicAppKey(env) {
  return String(env.KLIPY_WEB_API_KEY || env.KLIPY_API_KEY || "").trim();
}

function getGuestSessionSecret(env) {
  return String(env.GUEST_SESSION_SECRET || env.TURNSTILE_SECRET_KEY || env.EXPORT_SECRET || env.ADMIN_KEY || "").trim();
}

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url) {
  const clean = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function hmacSha256Base64Url(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return bytesToBase64Url(new Uint8Array(sig));
}

function generateCommunityNickname() {
  const buf = new Uint32Array(3);
  crypto.getRandomValues(buf);
  const adj = COMMUNITY_NICK_ADJECTIVES[buf[0] % COMMUNITY_NICK_ADJECTIVES.length];
  const noun = COMMUNITY_NICK_NOUNS[buf[1] % COMMUNITY_NICK_NOUNS.length];
  const num = 1000 + (buf[2] % 9000);
  return `${adj}${noun}-${num}`;
}

async function signGuestSession(env, payloadObj) {
  const secret = getGuestSessionSecret(env);
  if (!secret) throw new Error("Guest session signing secret is not configured");
  const enc = new TextEncoder();
  const payloadB64 = bytesToBase64Url(enc.encode(JSON.stringify(payloadObj)));
  const sigB64 = await hmacSha256Base64Url(secret, payloadB64);
  return `${payloadB64}.${sigB64}`;
}

async function verifyGuestSessionHeader(request, env) {
  const token = String(request.headers.get("X-AMAES-Guest-Session") || "").trim();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const secret = getGuestSessionSecret(env);
  if (!secret) return null;
  try {
    const expectedSig = await hmacSha256Base64Url(secret, parts[0]);
    if (!timingSafeEqual(expectedSig, parts[1])) return null;
    const rawJson = new TextDecoder().decode(base64UrlToBytes(parts[0]));
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.gh !== "string" || !/^[a-f0-9]{16,64}$/i.test(parsed.gh)) return null;
    if (typeof parsed.nick !== "string" || !COMMUNITY_NICK_RE.test(parsed.nick)) return null;
    if (!Number.isFinite(parsed.exp) || parsed.exp <= Date.now()) return null;
    return { guestHash: parsed.gh, nickname: parsed.nick, exp: parsed.exp, locked: Boolean(parsed.lk) };
  } catch (_) {
    return null;
  }
}

async function findLockedGuestNickname(env, guestHash) {
  if (!env.DB || !guestHash) return null;
  const commentRow = await env.DB.prepare(
    "SELECT guest_nickname FROM community_comments WHERE guest_hash = ? ORDER BY created_at ASC LIMIT 1"
  ).bind(guestHash).first();
  if (commentRow && typeof commentRow.guest_nickname === "string" && COMMUNITY_NICK_RE.test(commentRow.guest_nickname)) {
    return commentRow.guest_nickname;
  }
  const requestRow = await env.DB.prepare(
    "SELECT guest_nickname FROM course_requests WHERE guest_hash = ? ORDER BY created_at ASC LIMIT 1"
  ).bind(guestHash).first();
  if (requestRow && typeof requestRow.guest_nickname === "string" && COMMUNITY_NICK_RE.test(requestRow.guest_nickname)) {
    return requestRow.guest_nickname;
  }
  try {
    const subRow = await env.DB.prepare(
      "SELECT guest_nickname FROM portal_answer_submissions WHERE guest_hash = ? ORDER BY created_at ASC LIMIT 1"
    ).bind(guestHash).first();
    if (subRow && typeof subRow.guest_nickname === "string" && COMMUNITY_NICK_RE.test(subRow.guest_nickname)) {
      return subRow.guest_nickname;
    }
  } catch (_) {}
  return null;
}

function sanitizeCommunityText(raw, { minLen, maxLen, fieldName, allowEmpty = false }) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, error: `${fieldName} is required` };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldName} must be plain text` };
  }
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, error: `${fieldName} cannot be empty` };
  }
  if (cleaned.length < minLen) {
    return { ok: false, error: `${fieldName} must be at least ${minLen} characters` };
  }
  if (cleaned.length > maxLen) {
    return { ok: false, error: `${fieldName} must be at most ${maxLen} characters` };
  }
  if (COMMUNITY_HTML_TAG_RE.test(cleaned)) {
    return { ok: false, error: `${fieldName} must be plain text without HTML tags` };
  }
  if (COMMUNITY_EXTERNAL_URL_RE.test(cleaned)) {
    return { ok: false, error: `External links are not allowed in ${fieldName.toLowerCase()}` };
  }
  if (COMMUNITY_BANNED_BRAND_RE.test(cleaned)) {
    return { ok: false, error: `${fieldName} contains disallowed third-party references` };
  }
  return { ok: true, value: cleaned };
}

async function verifyTurnstileToken(token, remoteIp, env) {
  const secret = String(env.TURNSTILE_SECRET_KEY || "").trim();
  if (!secret) {
    return { ok: false, status: 503, error: "Verification service is not configured" };
  }
  if (typeof token !== "string" || token.trim().length < 10 || token.trim().length > 4096) {
    return { ok: false, status: 400, error: "Valid verification token is required" };
  }
  const verifyUrl = String(env.TURNSTILE_VERIFY_URL || "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  const form = new URLSearchParams();
  form.set("secret", secret);
  form.set("response", token.trim());
  if (remoteIp && remoteIp !== "anon") {
    form.set("remoteip", remoteIp);
  }
  try {
    const res = await fetch(verifyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString()
    });
    if (!res.ok) {
      return { ok: false, status: 503, error: "Verification check temporarily unavailable" };
    }
    const data = await res.json();
    if (!data || data.success !== true) {
      return { ok: false, status: 403, error: "Human verification failed. Please retry the check." };
    }
    const expectedHost = new URL(getAllowedPortalOrigin(env)).hostname;
    const allowLocalHost = String(env.ALLOW_LOCAL_TURNSTILE || "") === "true";
    if (data.hostname && data.hostname !== expectedHost && !(allowLocalHost && (data.hostname === "localhost" || data.hostname === "127.0.0.1"))) {
      return { ok: false, status: 403, error: "Verification hostname mismatch" };
    }
    return { ok: true };
  } catch (_) {
    return { ok: false, status: 503, error: "Verification check temporarily unavailable" };
  }
}

async function handleGuestVerify(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  const allowedOrigin = getAllowedPortalOrigin(env);
  if (request.headers.get("Origin") !== allowedOrigin) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ error: "Automated traffic is excluded" }, 403, corsHeaders);
  }
  const ip = getRateLimitKey(request, "anon");
  const ipRl = checkRateLimit("guest_verify_ip", ip, 12, 10 * 60_000);
  if (!ipRl.allowed) {
    return jsonResponse({ error: "Too many verification attempts. Please wait a few minutes." }, 429, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 8192);
  if (parsed.tooLarge) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const { turnstileToken, guestToken, preferredNickname } = parsed.payload;
  const verifyRes = await verifyTurnstileToken(turnstileToken, ip, env);
  if (!verifyRes.ok) {
    return jsonResponse({ error: verifyRes.error }, verifyRes.status, corsHeaders);
  }

  const cleanGuestToken = typeof guestToken === "string" && COMMUNITY_UUID_RE.test(guestToken.trim())
    ? guestToken.trim()
    : crypto.randomUUID();
  const pepper = getGuestSessionSecret(env);
  if (!pepper) {
    return jsonResponse({ error: "Guest sessions are not configured" }, 503, corsHeaders);
  }
  const guestHash = (await hashOwnerToken(`guest|${cleanGuestToken}|${pepper}`)).slice(0, 32);
  let lockedNick = null;
  try {
    lockedNick = await findLockedGuestNickname(env, guestHash);
  } catch (_) {
    lockedNick = null;
  }
  const locked = Boolean(lockedNick);
  const nickname = lockedNick || (
    typeof preferredNickname === "string" && COMMUNITY_NICK_RE.test(preferredNickname.trim())
      ? preferredNickname.trim()
      : generateCommunityNickname()
  );
  const exp = Date.now() + COMMUNITY_GUEST_SESSION_TTL_MS;
  const sessionToken = await signGuestSession(env, { gh: guestHash, nick: nickname, exp, lk: locked });

  return jsonResponse({
    success: true,
    sessionToken,
    nickname,
    locked,
    expiresAt: new Date(exp).toISOString()
  }, 200, corsHeaders);
}

async function handleGuestReroll(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }

  let lockedNick = null;
  try {
    lockedNick = await findLockedGuestNickname(env, guest.guestHash);
  } catch (_) {
    return jsonResponse({ error: "Could not verify guest handle status" }, 503, corsHeaders);
  }

  if (lockedNick || guest.locked) {
    const finalNick = lockedNick || guest.nickname;
    const lockedSessionToken = await signGuestSession(env, {
      gh: guest.guestHash,
      nick: finalNick,
      exp: guest.exp,
      lk: true
    });
    return jsonResponse({
      error: "Guest handle is locked after your first post.",
      locked: true,
      nickname: finalNick,
      sessionToken: lockedSessionToken,
      expiresAt: new Date(guest.exp).toISOString()
    }, 409, corsHeaders);
  }

  let preferredNickname = "";
  try {
    const rawText = await request.text();
    if (rawText && rawText.length <= 2048) {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && typeof parsed.preferredNickname === "string") {
        preferredNickname = parsed.preferredNickname.trim();
      }
    }
  } catch (_) {}

  let nextNick = COMMUNITY_NICK_RE.test(preferredNickname) && preferredNickname !== guest.nickname
    ? preferredNickname
    : generateCommunityNickname();
  for (let i = 0; i < 3 && nextNick === guest.nickname; i += 1) {
    nextNick = generateCommunityNickname();
  }

  const sessionToken = await signGuestSession(env, {
    gh: guest.guestHash,
    nick: nextNick,
    exp: guest.exp,
    lk: false
  });
  return jsonResponse({
    success: true,
    sessionToken,
    nickname: nextNick,
    locked: false,
    expiresAt: new Date(guest.exp).toISOString()
  }, 200, corsHeaders);
}

function resolveCommentAuthorRole(row) {
  if (!row || typeof row !== "object") return "guest";
  const uid = typeof row.user_id === "string" ? row.user_id.trim() : "";
  const gh = typeof row.guest_hash === "string" ? row.guest_hash.trim() : "";
  if (uid === "maintainer_official" || gh === "maintainer_official") return "maintainer";
  if (uid) return "member";
  return "guest";
}

async function handleGetComments(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (!env.DB) return jsonResponse({ error: "Comments database is not configured" }, 503, corsHeaders);

  const url = new URL(request.url);
  const subjectCode = String(url.searchParams.get("subject") || "").trim().toUpperCase();
  if (!isValidCommunitySubject(subjectCode)) {
    return jsonResponse({ error: "Valid subject code is required" }, 400, corsHeaders);
  }
  const sort = String(url.searchParams.get("sort") || "top").trim().toLowerCase() === "new" ? "new" : "top";
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "120", 10) || 120));
  const guest = await verifyGuestSessionHeader(request, env);

  try {
    const safety = await getCommunitySafetyState(env);
    const rowsRes = await (async () => {
      const cKey = `community_comments|${subjectCode}|${limit}`;
      const hit = getIsolateReadCache(env, cKey, 30_000);
      if (hit) return { results: JSON.parse(hit) };
      const fresh = await env.DB.prepare(
        `SELECT id, subject_code, parent_id, root_id, depth, title, flair, body, guest_hash, guest_nickname, user_id, upvotes, status, created_at,
                is_pinned, media_type, media_url, media_id, media_status, media_alt, media_width, media_height
         FROM community_comments
         WHERE subject_code = ? AND status IN ('active', 'hidden', 'deleted')
         ORDER BY created_at ASC
         LIMIT ?`
      ).bind(subjectCode, limit).all();
      setIsolateReadCache(env, cKey, JSON.stringify(Array.isArray(fresh?.results) ? fresh.results : []));
      return fresh;
    })();
    const rawRows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];

    // Keep deleted/hidden comments ONLY if they have at least one active descendant (tombstone preservation)
    const byId = new Map();
    const childrenByParent = new Map();
    for (const row of rawRows) {
      byId.set(row.id, row);
      const pid = row.parent_id || "";
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(row);
    }
    const activeMemo = new Map();
    const hasActiveSubtree = (id) => {
      if (activeMemo.has(id)) return activeMemo.get(id);
      const node = byId.get(id);
      if (!node) return false;
      if (node.status === "active") {
        activeMemo.set(id, true);
        return true;
      }
      const kids = childrenByParent.get(id) || [];
      for (const kid of kids) {
        if (hasActiveSubtree(kid.id)) {
          activeMemo.set(id, true);
          return true;
        }
      }
      activeMemo.set(id, false);
      return false;
    };

    const visibleRows = rawRows.filter((r) => hasActiveSubtree(r.id));
    let votedSet = new Set();
    if (guest && visibleRows.length > 0) {
      const voteRes = await env.DB.prepare(
        `SELECT v.comment_id
         FROM community_comment_votes v
         INNER JOIN community_comments c ON c.id = v.comment_id
         WHERE c.subject_code = ? AND v.voter_hash = ?`
      ).bind(subjectCode, guest.guestHash).all();
      votedSet = new Set((voteRes?.results || []).map((r) => r.comment_id));
    }

    let activeCount = 0;
    const comments = visibleRows.map((row) => {
      const isRemoved = row.status !== "active";
      if (!isRemoved) activeCount += 1;
      const isOwn = Boolean(!isRemoved && guest && row.guest_hash === guest.guestHash);
      const media = isRemoved ? null : formatPublicCommentMedia(row, { isOwn });
      return {
        id: row.id,
        parentId: row.parent_id || null,
        rootId: row.root_id || row.id,
        depth: Number(row.depth || 0),
        isPinned: Boolean(!isRemoved && Number(row.is_pinned || 0) === 1),
        ...(!isRemoved && row.title ? { title: row.title } : {}),
        ...(!isRemoved && row.flair ? { flair: row.flair } : {}),
        removed: isRemoved,
        body: isRemoved ? "[comment removed]" : row.body,
        ...(media ? { media } : {}),
        nickname: isRemoved ? "Guest" : row.guest_nickname,
        authorRole: isRemoved ? "guest" : resolveCommentAuthorRole(row),
        upvotes: isRemoved ? 0 : Number(row.upvotes || 0),
        createdAt: row.created_at,
        isOwn,
        votedByMe: Boolean(!isRemoved && guest && votedSet.has(row.id))
      };
    });

    const klipyAppKey = getKlipyPublicAppKey(env);
    return new Response(JSON.stringify({
      subjectCode,
      sort,
      total: activeCount,
      comments,
      communityReadOnly: safety.communityReadOnly,
      ...(safety.communityReadOnly ? { pauseReason: safety.pauseReason } : {}),
      requireImagePreApproval: safety.requireImagePreApproval,
      gifPickerEnabled: Boolean(klipyAppKey || String(env.GIPHY_API_KEY || "").trim()),
      ...(klipyAppKey ? { klipyAppKey } : {}),
      turnstileSiteKey: getTurnstileSiteKey(env)
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": guest ? "private, no-store" : "public, max-age=30"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "Failed to load comments" }, 503, corsHeaders);
  }
}

async function handleCreateComment(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Comments database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;

  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 240_000);
  if (parsed.tooLarge) return jsonResponse({ error: "Comment payload is too large (images must be under 120 KB WebP)" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const { subjectCode: rawCode, title: rawTitle, flair: rawFlair, body: rawBody, parentId: rawParentId, website, media: rawMedia } = parsed.payload;
  if (typeof website === "string" && website.trim() !== "") {
    return jsonResponse({ error: "Invalid submission" }, 400, corsHeaders);
  }

  const subjectCode = String(rawCode || "").trim().toUpperCase();
  if (!isValidCommunitySubject(subjectCode)) {
    return jsonResponse({ error: "Valid subjectCode is required" }, 400, corsHeaders);
  }
  const isReply = typeof rawParentId === "string" && rawParentId.trim().length > 0;
  const metaCheck = sanitizeThreadTitleAndFlair(rawTitle, rawFlair, { isReply, isMaintainer: false });
  if (!metaCheck.ok) {
    return jsonResponse({ error: metaCheck.error }, 400, corsHeaders);
  }
  const hasMediaPayload = rawMedia !== undefined && rawMedia !== null;
  const hasTitleText = Boolean(metaCheck.title);
  const cleanBody = sanitizeCommunityText(rawBody, {
    minLen: (hasMediaPayload || hasTitleText) ? 0 : 1,
    maxLen: 600,
    fieldName: "Comment",
    allowEmpty: hasMediaPayload || hasTitleText
  });
  if (!cleanBody.ok) {
    return jsonResponse({ error: cleanBody.error }, 400, corsHeaders);
  }

  const ip = getRateLimitKey(request, "anon");
  const rlBurst = checkRateLimit("comment_attempt_min", `${guest.guestHash}:${ip}`, 20, 60_000);
  if (!rlBurst.allowed) {
    return jsonResponse({ error: "Too many comment attempts. Please wait a minute." }, 429, corsHeaders);
  }

  let parentId = null;
  let rootId = null;
  let depth = 0;

  try {
    const safety = await getCommunitySafetyState(env);
    const mediaPrep = await validateAndPrepareCommentMedia(rawMedia, {
      autoApprove: safety.requireImagePreApproval ? "pending" : "unreviewed",
      env,
      request,
      guestHash: guest.guestHash
    });
    if (!mediaPrep.ok) {
      return jsonResponse({ error: mediaPrep.error }, mediaPrep.status || 400, corsHeaders);
    }
    const media = mediaPrep.media;

    const rl10m = checkRateLimit("comment_10m", guest.guestHash, 3, 10 * 60_000);
    if (!rl10m.allowed) {
      return jsonResponse({ error: "Posting too fast. Please wait a few minutes." }, 429, corsHeaders);
    }
    const rlDay = checkRateLimit("comment_day", `${guest.guestHash}:${ip}`, 15, 24 * 60 * 60_000);
    if (!rlDay.allowed) {
      return jsonResponse({ error: "Daily comment limit reached." }, 429, corsHeaders);
    }

    if (typeof rawParentId === "string" && rawParentId.trim()) {
      const cleanPid = rawParentId.trim();
      const parentRow = await env.DB.prepare(
        "SELECT id, subject_code, root_id, depth, status FROM community_comments WHERE id = ?"
      ).bind(cleanPid).first();
      if (!parentRow || parentRow.subject_code !== subjectCode || parentRow.status !== "active") {
        return jsonResponse({ error: "Parent comment not found" }, 404, corsHeaders);
      }
      parentId = parentRow.id;
      rootId = parentRow.root_id || parentRow.id;
      depth = Math.min(COMMUNITY_MAX_COMMENT_DEPTH, Number(parentRow.depth || 0) + 1);
    }

    const id = `c_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (!rootId) rootId = id;
    const nowIso = new Date().toISOString();
    const lockedNick = await findLockedGuestNickname(env, guest.guestHash);
    const effectiveNickname = lockedNick || guest.nickname;

    await env.DB.prepare(
      `INSERT INTO community_comments
       (id, subject_code, parent_id, root_id, depth, title, flair, body, guest_hash, guest_nickname, user_id, upvotes, flag_count, status, created_at, updated_at,
        is_pinned, reviewed_at, media_type, media_url, media_id, media_status, media_alt, media_width, media_height)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 'active', ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, subjectCode, parentId, rootId, depth, metaCheck.title, metaCheck.flair, cleanBody.value, guest.guestHash, effectiveNickname, nowIso, nowIso,
      media ? media.type : "",
      media ? media.url : "",
      media ? media.mediaId : "",
      media ? media.status : "none",
      media ? media.alt : "",
      media ? media.width : 0,
      media ? media.height : 0
    ).run();

    if (media && media.uploadRecord) {
      await env.DB.prepare(
        `INSERT INTO community_media (id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        media.uploadRecord.id,
        id,
        media.uploadRecord.mimeType,
        media.uploadRecord.sizeBytes,
        media.uploadRecord.width,
        media.uploadRecord.height,
        media.uploadRecord.dataBase64,
        media.uploadRecord.status,
        nowIso
      ).run();
    }
    await trackDailyWrite(env, media && media.uploadRecord ? 2 : 1);

    const lockedSessionToken = await signGuestSession(env, {
      gh: guest.guestHash,
      nick: effectiveNickname,
      exp: guest.exp,
      lk: true
    });

    const publicMedia = media ? formatPublicCommentMedia({
      media_type: media.type,
      media_url: media.url,
      media_status: media.status,
      media_alt: media.alt,
      media_width: media.width,
      media_height: media.height
    }, { isOwn: true }) : null;

    return jsonResponse({
      success: true,
      guestSession: {
        sessionToken: lockedSessionToken,
        nickname: effectiveNickname,
        locked: true,
        expiresAt: new Date(guest.exp).toISOString()
      },
      comment: {
        id,
        parentId,
        rootId,
        depth,
        isPinned: false,
        ...(metaCheck.title ? { title: metaCheck.title } : {}),
        ...(metaCheck.flair ? { flair: metaCheck.flair } : {}),
        removed: false,
        body: cleanBody.value,
        ...(publicMedia ? { media: publicMedia } : {}),
        nickname: effectiveNickname,
        authorRole: "guest",
        upvotes: 0,
        createdAt: nowIso,
        isOwn: true,
        votedByMe: false
      }
    }, 201, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to save comment" }, 503, corsHeaders);
  }
}

async function handleDeleteComment(request, env, commentId) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Comments database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }
  try {
    const existing = await env.DB.prepare(
      "SELECT id, guest_hash, status FROM community_comments WHERE id = ?"
    ).bind(commentId).first();
    if (!existing || existing.status === "deleted") {
      return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
    }
    if (existing.guest_hash !== guest.guestHash) {
      return jsonResponse({ error: "You can only delete your own comment" }, 403, corsHeaders);
    }
    await env.DB.prepare(
      "UPDATE community_comments SET status = 'deleted', updated_at = ? WHERE id = ?"
    ).bind(new Date().toISOString(), commentId).run();
    try {
      await env.DB.prepare("DELETE FROM community_media WHERE comment_id = ?").bind(commentId).run();
    } catch (_) {}
    await trackDailyWrite(env, 1);
    return jsonResponse({ success: true, id: commentId }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to delete comment" }, 503, corsHeaders);
  }
}

async function handleVoteComment(request, env, commentId) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Comments database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }
  const rl = checkRateLimit("community_vote", guest.guestHash, 40, 60 * 60_000);
  if (!rl.allowed) {
    return jsonResponse({ error: "Vote rate limit reached. Try again later." }, 429, corsHeaders);
  }
  try {
    const comment = await env.DB.prepare(
      "SELECT id, status, upvotes FROM community_comments WHERE id = ?"
    ).bind(commentId).first();
    if (!comment || comment.status !== "active") {
      return jsonResponse({ error: "Comment not found" }, 404, corsHeaders);
    }
    const existingVote = await env.DB.prepare(
      "SELECT comment_id FROM community_comment_votes WHERE comment_id = ? AND voter_hash = ?"
    ).bind(commentId, guest.guestHash).first();
    const nowIso = new Date().toISOString();
    let voted = false;
    if (existingVote) {
      await env.DB.prepare(
        "DELETE FROM community_comment_votes WHERE comment_id = ? AND voter_hash = ?"
      ).bind(commentId, guest.guestHash).run();
      await env.DB.prepare(
        "UPDATE community_comments SET upvotes = MAX(0, upvotes - 1), updated_at = ? WHERE id = ?"
      ).bind(nowIso, commentId).run();
      voted = false;
    } else {
      const ins = await env.DB.prepare(
        "INSERT OR IGNORE INTO community_comment_votes (comment_id, voter_hash, user_id, created_at) VALUES (?, ?, NULL, ?)"
      ).bind(commentId, guest.guestHash, nowIso).run();
      if (Number(ins?.meta?.changes || 0) > 0) {
        await env.DB.prepare(
          "UPDATE community_comments SET upvotes = upvotes + 1, updated_at = ? WHERE id = ?"
        ).bind(nowIso, commentId).run();
      }
      voted = true;
    }
    const updated = await env.DB.prepare(
      "SELECT upvotes FROM community_comments WHERE id = ?"
    ).bind(commentId).first();
    await trackDailyWrite(env, 2);
    return jsonResponse({
      success: true,
      id: commentId,
      voted,
      upvotes: Number(updated?.upvotes || 0)
    }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to update vote" }, 503, corsHeaders);
  }
}

async function handleGetRequests(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (!env.DB) return jsonResponse({ error: "Requests database is not configured" }, 503, corsHeaders);

  const url = new URL(request.url);
  const sort = String(url.searchParams.get("sort") || "top").trim().toLowerCase() === "new" ? "new" : "top";
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "60", 10) || 60));
  const guest = await verifyGuestSessionHeader(request, env);

  try {
    const orderSql = sort === "new"
      ? "ORDER BY created_at DESC"
      : "ORDER BY upvotes DESC, created_at DESC";
    const rowsRes = await (async () => {
      const reqKey = `community_requests|${sort}|${limit}`;
      const hit = getIsolateReadCache(env, reqKey, 30_000);
      if (hit) return { results: JSON.parse(hit) };
      const fresh = await env.DB.prepare(
        `SELECT id, subject_code, subject_title, note, guest_hash, guest_nickname, upvotes, status, created_at
         FROM course_requests
         WHERE status IN ('open', 'fulfilled')
         ${orderSql}
         LIMIT ?`
      ).bind(limit).all();
      setIsolateReadCache(env, reqKey, JSON.stringify(Array.isArray(fresh?.results) ? fresh.results : []));
      return fresh;
    })();
    const rows = Array.isArray(rowsRes?.results) ? rowsRes.results : [];

    let votedSet = new Set();
    if (guest && rows.length > 0) {
      const voteRes = await env.DB.prepare(
        "SELECT request_id FROM course_request_votes WHERE voter_hash = ?"
      ).bind(guest.guestHash).all();
      votedSet = new Set((voteRes?.results || []).map((r) => r.request_id));
    }

    const requests = rows.map((row) => ({
      id: row.id,
      subjectCode: row.subject_code,
      subjectTitle: row.subject_title,
      note: row.note || "",
      nickname: row.guest_nickname,
      upvotes: Number(row.upvotes || 0),
      status: row.status,
      createdAt: row.created_at,
      isOwn: Boolean(guest && row.guest_hash === guest.guestHash),
      votedByMe: Boolean(guest && votedSet.has(row.id))
    }));

    return new Response(JSON.stringify({
      sort,
      total: requests.length,
      requests,
      turnstileSiteKey: getTurnstileSiteKey(env)
    }), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": guest ? "private, no-store" : "public, max-age=30"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "Failed to load requests" }, 503, corsHeaders);
  }
}

async function handleCreateRequest(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Requests database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;

  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 8192);
  if (parsed.tooLarge) return jsonResponse({ error: "Request payload is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const { subjectCode: rawCode, subjectTitle: rawTitle, note: rawNote, website } = parsed.payload;
  if (typeof website === "string" && website.trim() !== "") {
    return jsonResponse({ error: "Invalid submission" }, 400, corsHeaders);
  }

  const subjectCode = String(rawCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{2,8}\d{3,5}[A-Z]?$/.test(subjectCode)) {
    return jsonResponse({ error: "Enter a valid subject code (e.g. IT6205A, GE6116)" }, 400, corsHeaders);
  }
  const cleanTitle = sanitizeCommunityText(rawTitle, { minLen: 3, maxLen: 120, fieldName: "Subject title" });
  if (!cleanTitle.ok) return jsonResponse({ error: cleanTitle.error }, 400, corsHeaders);
  const cleanNote = sanitizeCommunityText(rawNote, { minLen: 0, maxLen: 400, fieldName: "Note", allowEmpty: true });
  if (!cleanNote.ok) return jsonResponse({ error: cleanNote.error }, 400, corsHeaders);

  const ip = getRateLimitKey(request, "anon");
  const rl = checkRateLimit("course_request_day", `${guest.guestHash}:${ip}`, 5, 24 * 60 * 60_000);
  if (!rl.allowed) {
    return jsonResponse({ error: "Daily request limit reached." }, 429, corsHeaders);
  }

  const nowIso = new Date().toISOString();
  try {
    // Smart duplicate handling: if this subject code is already requested, upvote it instead of failing
    const existing = await env.DB.prepare(
      "SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at FROM course_requests WHERE subject_code = ? AND status IN ('open', 'fulfilled')"
    ).bind(subjectCode).first();
    if (existing) {
      const ins = await env.DB.prepare(
        "INSERT OR IGNORE INTO course_request_votes (request_id, voter_hash, user_id, created_at) VALUES (?, ?, NULL, ?)"
      ).bind(existing.id, guest.guestHash, nowIso).run();
      let upvotes = Number(existing.upvotes || 0);
      if (Number(ins?.meta?.changes || 0) > 0) {
        await env.DB.prepare(
          "UPDATE course_requests SET upvotes = upvotes + 1, updated_at = ? WHERE id = ?"
        ).bind(nowIso, existing.id).run();
        upvotes += 1;
      }
      return jsonResponse({
        success: true,
        merged: true,
        request: {
          id: existing.id,
          subjectCode: existing.subject_code,
          subjectTitle: existing.subject_title,
          note: existing.note || "",
          nickname: existing.guest_nickname,
          upvotes,
          status: existing.status,
          createdAt: existing.created_at,
          isOwn: false,
          votedByMe: true
        }
      }, 200, corsHeaders);
    }

    const id = `r_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const lockedNick = await findLockedGuestNickname(env, guest.guestHash);
    const effectiveNickname = lockedNick || guest.nickname;
    await env.DB.prepare(
      `INSERT INTO course_requests
       (id, subject_code, subject_title, note, guest_hash, guest_nickname, user_id, upvotes, flag_count, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 1, 0, 'open', ?, ?)`
    ).bind(id, subjectCode, cleanTitle.value, cleanNote.value, guest.guestHash, effectiveNickname, nowIso, nowIso).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO course_request_votes (request_id, voter_hash, user_id, created_at) VALUES (?, ?, NULL, ?)"
    ).bind(id, guest.guestHash, nowIso).run();
    await trackDailyWrite(env, 2);

    const lockedSessionToken = await signGuestSession(env, {
      gh: guest.guestHash,
      nick: effectiveNickname,
      exp: guest.exp,
      lk: true
    });

    return jsonResponse({
      success: true,
      merged: false,
      guestSession: {
        sessionToken: lockedSessionToken,
        nickname: effectiveNickname,
        locked: true,
        expiresAt: new Date(guest.exp).toISOString()
      },
      request: {
        id,
        subjectCode,
        subjectTitle: cleanTitle.value,
        note: cleanNote.value,
        nickname: effectiveNickname,
        upvotes: 1,
        status: "open",
        createdAt: nowIso,
        isOwn: true,
        votedByMe: true
      }
    }, 201, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to save request" }, 503, corsHeaders);
  }
}

async function handleVoteRequest(request, env, requestId) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Requests database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }
  const rl = checkRateLimit("community_vote", guest.guestHash, 40, 60 * 60_000);
  if (!rl.allowed) {
    return jsonResponse({ error: "Vote rate limit reached. Try again later." }, 429, corsHeaders);
  }
  try {
    const item = await env.DB.prepare(
      "SELECT id, status, upvotes FROM course_requests WHERE id = ?"
    ).bind(requestId).first();
    if (!item || (item.status !== "open" && item.status !== "fulfilled")) {
      return jsonResponse({ error: "Request not found" }, 404, corsHeaders);
    }
    const existingVote = await env.DB.prepare(
      "SELECT request_id FROM course_request_votes WHERE request_id = ? AND voter_hash = ?"
    ).bind(requestId, guest.guestHash).first();
    const nowIso = new Date().toISOString();
    let voted = false;
    if (existingVote) {
      await env.DB.prepare(
        "DELETE FROM course_request_votes WHERE request_id = ? AND voter_hash = ?"
      ).bind(requestId, guest.guestHash).run();
      await env.DB.prepare(
        "UPDATE course_requests SET upvotes = MAX(0, upvotes - 1), updated_at = ? WHERE id = ?"
      ).bind(nowIso, requestId).run();
      voted = false;
    } else {
      const ins = await env.DB.prepare(
        "INSERT OR IGNORE INTO course_request_votes (request_id, voter_hash, user_id, created_at) VALUES (?, ?, NULL, ?)"
      ).bind(requestId, guest.guestHash, nowIso).run();
      if (Number(ins?.meta?.changes || 0) > 0) {
        await env.DB.prepare(
          "UPDATE course_requests SET upvotes = upvotes + 1, updated_at = ? WHERE id = ?"
        ).bind(nowIso, requestId).run();
      }
      voted = true;
    }
    const updated = await env.DB.prepare(
      "SELECT upvotes FROM course_requests WHERE id = ?"
    ).bind(requestId).first();
    await trackDailyWrite(env, 2);
    return jsonResponse({
      success: true,
      id: requestId,
      voted,
      upvotes: Number(updated?.upvotes || 0)
    }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to update vote" }, 503, corsHeaders);
  }
}

async function handleCommunityFlag(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Moderation database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }
  const rl = checkRateLimit("community_flag", guest.guestHash, 15, 60 * 60_000);
  if (!rl.allowed) {
    return jsonResponse({ error: "Too many reports. Please wait." }, 429, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 4096);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid report payload" }, 400, corsHeaders);
  }
  const targetType = String(parsed.payload.targetType || "").trim();
  const targetId = String(parsed.payload.targetId || "").trim();
  const reason = String(parsed.payload.reason || "spam").trim().slice(0, 40) || "spam";
  if ((targetType !== "comment" && targetType !== "request") || !targetId || targetId.length > 64) {
    return jsonResponse({ error: "Valid targetType and targetId are required" }, 400, corsHeaders);
  }
  const table = targetType === "comment" ? "community_comments" : "course_requests";
  const nowIso = new Date().toISOString();

  try {
    const target = await env.DB.prepare(`SELECT id, status, flag_count FROM ${table} WHERE id = ?`).bind(targetId).first();
    if (!target || target.status === "deleted") {
      return jsonResponse({ error: "Item not found" }, 404, corsHeaders);
    }
    const ins = await env.DB.prepare(
      "INSERT OR IGNORE INTO community_flags (target_type, target_id, reporter_hash, reason, created_at) VALUES (?, ?, ?, ?, ?)"
    ).bind(targetType, targetId, guest.guestHash, reason, nowIso).run();
    let hidden = target.status === "hidden";
    if (Number(ins?.meta?.changes || 0) > 0) {
      const nextCount = Number(target.flag_count || 0) + 1;
      if (nextCount >= COMMUNITY_FLAG_HIDE_THRESHOLD) {
        hidden = true;
        await env.DB.prepare(
          `UPDATE ${table} SET flag_count = ?, status = 'hidden', updated_at = ? WHERE id = ?`
        ).bind(nextCount, nowIso, targetId).run();
        if (targetType === "comment") {
          try {
            await env.DB.prepare("UPDATE community_media SET status = 'pending' WHERE comment_id = ?").bind(targetId).run();
          } catch (_) {}
        }
      } else {
        await env.DB.prepare(
          `UPDATE ${table} SET flag_count = ?, updated_at = ? WHERE id = ?`
        ).bind(nextCount, nowIso, targetId).run();
      }
      await trackDailyWrite(env, 2);
    }
    return jsonResponse({ success: true, hidden }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to submit report" }, 503, corsHeaders);
  }
}

async function handleCommunitySummary(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (!env.DB) return jsonResponse({ error: "Community database is not configured" }, 503, corsHeaders);
  const cachedCommunity = getIsolateReadCache(env, "community_summary", 45_000);
  if (cachedCommunity) {
    return new Response(cachedCommunity, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  }
  try {
    const safety = await getCommunitySafetyState(env);
    const subjAggRes = await env.DB.prepare(
      `SELECT subject_code, COUNT(*) AS comment_count, MAX(created_at) AS last_activity_at
       FROM community_comments
       WHERE status = 'active'
       GROUP BY subject_code`
    ).all();
    const subjAggRows = Array.isArray(subjAggRes?.results) ? subjAggRes.results : [];
    const subjectCommentCounts = {};
    let totalCommentsAll = 0;
    for (const r of subjAggRows) {
      if (!r || !r.subject_code) continue;
      const n = Number(r.comment_count || 0);
      subjectCommentCounts[String(r.subject_code)] = n;
      totalCommentsAll += n;
    }
    const FORUM_PSEUDO_SUBJECTS = new Set(["GENERAL", "TOOLKIT", "SHS", "REVIEWS"]);
    const activeSubjRes = {
      results: subjAggRows
        .filter((r) => r && r.subject_code && !FORUM_PSEUDO_SUBJECTS.has(String(r.subject_code)))
        .sort((a, b) => Number(b.comment_count || 0) - Number(a.comment_count || 0) ||
          String(b.last_activity_at || "").localeCompare(String(a.last_activity_at || "")))
        .slice(0, 8)
    };
    const recentCommentsRes = await env.DB.prepare(
      `SELECT id, subject_code, parent_id, title, flair, body, guest_hash, guest_nickname, user_id, upvotes, created_at,
              is_pinned, media_type, media_url, media_status, media_alt, media_width, media_height
       FROM community_comments
       WHERE status = 'active'
       ORDER BY created_at DESC
       LIMIT 10`
    ).all();
    const topReqRes = await env.DB.prepare(
      `SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at
       FROM course_requests
       WHERE status = 'open'
       ORDER BY upvotes DESC, created_at DESC
       LIMIT 8`
    ).all();
    const countsRow = await env.DB.prepare(
      "SELECT COUNT(*) AS open_requests FROM course_requests WHERE status = 'open'"
    ).first();

    const klipyAppKey = getKlipyPublicAppKey(env);
    const communityBody = JSON.stringify({
      generatedAt: new Date().toISOString(),
      communityReadOnly: safety.communityReadOnly,
      requireImagePreApproval: safety.requireImagePreApproval,
      gifPickerEnabled: Boolean(klipyAppKey || String(env.GIPHY_API_KEY || "").trim()),
      ...(klipyAppKey ? { klipyAppKey } : {}),
      turnstileSiteKey: getTurnstileSiteKey(env),
      subjectCommentCounts,
      ...(safety.communityReadOnly ? { pauseReason: safety.pauseReason } : {}),
      counts: {
        totalComments: totalCommentsAll,
        activeSubjects: subjAggRows.length,
        openRequests: Number(countsRow?.open_requests || 0)
      },
      mostActiveSubjects: (activeSubjRes?.results || []).map((r) => ({
        subjectCode: r.subject_code,
        commentCount: Number(r.comment_count || 0),
        lastActivityAt: r.last_activity_at
      })),
      recentComments: (recentCommentsRes?.results || []).map((r) => {
        const media = formatPublicCommentMedia(r, { isOwn: false });
        return {
          id: r.id,
          subjectCode: r.subject_code,
          isReply: Boolean(r.parent_id),
          isPinned: Number(r.is_pinned || 0) === 1,
          ...(r.title ? { title: r.title } : {}),
          ...(r.flair ? { flair: r.flair } : {}),
          body: r.body,
          ...(media ? { media } : {}),
          nickname: r.guest_nickname,
          authorRole: resolveCommentAuthorRole(r),
          upvotes: Number(r.upvotes || 0),
          createdAt: r.created_at
        };
      }),
      topRequests: (topReqRes?.results || []).map((r) => ({
        id: r.id,
        subjectCode: r.subject_code,
        subjectTitle: r.subject_title,
        note: r.note || "",
        nickname: r.guest_nickname,
        upvotes: Number(r.upvotes || 0),
        status: r.status,
        createdAt: r.created_at
      }))
    });
    setIsolateReadCache(env, "community_summary", communityBody);
    return new Response(communityBody, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=120"
      }
    });
  } catch (_) {
    return jsonResponse({ error: "Failed to load community summary" }, 503, corsHeaders);
  }
}

function isRateLimitBlocked(bucket, key, limit) {
  const existing = rateLimitMap.get(`${bucket}:${key}`);
  if (!existing) return { blocked: false, retryAfterSeconds: 0 };
  const elapsed = Date.now() - existing.windowStart;
  if (elapsed >= existing.windowMs) return { blocked: false, retryAfterSeconds: 0 };
  if (existing.count >= limit) {
    return {
      blocked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.windowMs - elapsed) / 1000))
    };
  }
  return { blocked: false, retryAfterSeconds: 0 };
}

function authorizeCommunityModRequest(request, env, adminCorsHeaders) {
  const modKey = String(env.COMMUNITY_MOD_KEY || "").trim();
  const adminKey = String(env.ADMIN_KEY || env.ADMIN_SECRET || "").trim();
  if (!modKey && !adminKey) {
    return { ok: false, response: jsonResponse({ error: "Admin endpoint is not configured" }, 503, adminCorsHeaders) };
  }

  const ip = getRateLimitKey(request, "anon");
  const failStatus = isRateLimitBlocked("admin_community_fail", ip, 10);
  if (failStatus.blocked) {
    return {
      ok: false,
      response: new Response(JSON.stringify({ error: "Too many failed authorization attempts. Please wait." }), {
        status: 429,
        headers: {
          ...adminCorsHeaders,
          "Content-Type": "application/json",
          "Retry-After": String(failStatus.retryAfterSeconds)
        }
      })
    };
  }

  const secret = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const valid = Boolean(
    secret && ((modKey && timingSafeEqual(secret, modKey)) || (adminKey && timingSafeEqual(secret, adminKey)))
  );
  if (!valid) {
    checkRateLimit("admin_community_fail", ip, 10, 15 * 60_000);
    return { ok: false, response: jsonResponse({ error: "Unauthorized" }, 401, adminCorsHeaders) };
  }

  const okRl = checkRateLimit("admin_community_ok", ip, 120, 60_000);
  if (!okRl.allowed) {
    return {
      ok: false,
      response: new Response(JSON.stringify({ error: "Moderation rate limit reached. Slow down." }), {
        status: 429,
        headers: {
          ...adminCorsHeaders,
          "Content-Type": "application/json",
          "Retry-After": String(okRl.retryAfterSeconds || 60)
        }
      })
    };
  }

  return { ok: true };
}

async function handleAdminCommunityRecent(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const url = new URL(request.url);
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
  try {
    const commentsRes = await env.DB.prepare(
      "SELECT id, subject_code, parent_id, body, guest_nickname, upvotes, flag_count, status, created_at FROM community_comments ORDER BY created_at DESC LIMIT ?"
    ).bind(limit).all();
    const requestsRes = await env.DB.prepare(
      "SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, flag_count, status, created_at FROM course_requests ORDER BY created_at DESC LIMIT ?"
    ).bind(limit).all();
    return jsonResponse({
      comments: commentsRes?.results || [],
      requests: requestsRes?.results || []
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to query recent items" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityFlagged(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const commentsRes = await env.DB.prepare(
      "SELECT id, subject_code, body, guest_nickname, flag_count, status, created_at FROM community_comments WHERE flag_count > 0 OR status = 'hidden' ORDER BY flag_count DESC, created_at DESC LIMIT 50"
    ).all();
    const requestsRes = await env.DB.prepare(
      "SELECT id, subject_code, subject_title, note, guest_nickname, flag_count, status, created_at FROM course_requests WHERE flag_count > 0 OR status = 'hidden' ORDER BY flag_count DESC, created_at DESC LIMIT 50"
    ).all();
    return jsonResponse({
      comments: commentsRes?.results || [],
      requests: requestsRes?.results || []
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to query flagged items" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityModerate(request, env, adminCorsHeaders) {
  invalidateIsolateReadCache(env, "community_");
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const parsed = await readBoundedJson(request, 4096);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const { targetType, targetId, action } = parsed.payload;
  if ((targetType !== "comment" && targetType !== "request" && targetType !== "message") || typeof targetId !== "string" || !targetId.trim()) {
    return jsonResponse({ error: "Valid targetType and targetId are required" }, 400, adminCorsHeaders);
  }
  const id = targetId.trim();
  const nowIso = new Date().toISOString();

  if (targetType === "message") {
    try {
      if (action === "archive") {
        const res = await env.DB.prepare(
          "UPDATE maintainer_messages SET status = 'archived', reviewed_at = ?, updated_at = ? WHERE id = ?"
        ).bind(nowIso, nowIso, id).run();
        if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Message not found" }, 404, adminCorsHeaders);
        return jsonResponse({ success: true, targetType, targetId: id, action, status: "archived", reviewedAt: nowIso }, 200, adminCorsHeaders);
      }
      if (action === "unarchive" || action === "restore") {
        const res = await env.DB.prepare(
          "UPDATE maintainer_messages SET status = 'unread', reviewed_at = NULL, updated_at = ? WHERE id = ?"
        ).bind(nowIso, id).run();
        if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Message not found" }, 404, adminCorsHeaders);
        return jsonResponse({ success: true, targetType, targetId: id, action, status: "unread", reviewedAt: null }, 200, adminCorsHeaders);
      }
      if (action === "delete") {
        const res = await env.DB.prepare(
          "UPDATE maintainer_messages SET status = 'deleted', reviewed_at = ?, updated_at = ? WHERE id = ?"
        ).bind(nowIso, nowIso, id).run();
        if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Message not found" }, 404, adminCorsHeaders);
        try {
          await env.DB.prepare("DELETE FROM maintainer_ticket_files WHERE ticket_id = ?").bind(id).run();
        } catch (_) {}
        return jsonResponse({ success: true, targetType, targetId: id, action, status: "deleted", reviewedAt: nowIso }, 200, adminCorsHeaders);
      }
      return jsonResponse({ error: "Invalid moderation action for message" }, 400, adminCorsHeaders);
    } catch (_) {
      return jsonResponse({ error: "Message moderation update failed" }, 503, adminCorsHeaders);
    }
  }

  const table = targetType === "comment" ? "community_comments" : "course_requests";

  try {
    if (action === "pin" || action === "unpin") {
      if (targetType !== "comment") {
        return jsonResponse({ error: "Only comments can be pinned" }, 400, adminCorsHeaders);
      }
      const pinVal = action === "pin" ? 1 : 0;
      const res = await env.DB.prepare(
        "UPDATE community_comments SET is_pinned = ?, updated_at = ? WHERE id = ?"
      ).bind(pinVal, nowIso, id).run();
      if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Item not found" }, 404, adminCorsHeaders);
      return jsonResponse({ success: true, targetType, targetId: id, action, isPinned: pinVal === 1 }, 200, adminCorsHeaders);
    }

    if (action === "approve_media" || action === "reject_media" || action === "unapprove_media") {
      if (targetType !== "comment") {
        return jsonResponse({ error: "Media approval is only valid for comments" }, 400, adminCorsHeaders);
      }
      const nextMediaStatus =
        action === "approve_media" ? "approved" :
        action === "unapprove_media" ? "unreviewed" :
        "rejected";
      const res = nextMediaStatus === "approved"
        ? await env.DB.prepare(
            "UPDATE community_comments SET media_status = 'approved', reviewed_at = ?, updated_at = ? WHERE id = ?"
          ).bind(nowIso, nowIso, id).run()
        : nextMediaStatus === "unreviewed"
          ? await env.DB.prepare(
              "UPDATE community_comments SET media_status = 'unreviewed', reviewed_at = NULL, updated_at = ? WHERE id = ?"
            ).bind(nowIso, id).run()
          : await env.DB.prepare(
              "UPDATE community_comments SET media_status = 'rejected', media_url = '', reviewed_at = ?, updated_at = ? WHERE id = ?"
            ).bind(nowIso, nowIso, id).run();
      if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Item not found" }, 404, adminCorsHeaders);
      try {
        if (nextMediaStatus === "approved") {
          await env.DB.prepare("UPDATE community_media SET status = 'approved' WHERE comment_id = ?").bind(id).run();
        } else if (nextMediaStatus === "unreviewed") {
          await env.DB.prepare("UPDATE community_media SET status = 'unreviewed' WHERE comment_id = ?").bind(id).run();
        } else {
          await env.DB.prepare("DELETE FROM community_media WHERE comment_id = ?").bind(id).run();
        }
      } catch (_) {}
      return jsonResponse({ success: true, targetType, targetId: id, action, mediaStatus: nextMediaStatus }, 200, adminCorsHeaders);
    }

    if (action === "archive" || action === "unarchive" || action === "dismiss_flags") {
      const res = action === "dismiss_flags"
        ? await env.DB.prepare(
            `UPDATE ${table} SET flag_count = 0, reviewed_at = ?, updated_at = ? WHERE id = ?`
          ).bind(nowIso, nowIso, id).run()
        : action === "unarchive"
          ? await env.DB.prepare(
              `UPDATE ${table} SET reviewed_at = NULL, updated_at = ? WHERE id = ?`
            ).bind(nowIso, id).run()
          : await env.DB.prepare(
              `UPDATE ${table} SET reviewed_at = ?, updated_at = ? WHERE id = ?`
            ).bind(nowIso, nowIso, id).run();
      if (Number(res?.meta?.changes || 0) === 0) return jsonResponse({ error: "Item not found" }, 404, adminCorsHeaders);
      return jsonResponse({ success: true, targetType, targetId: id, action, reviewedAt: action === "unarchive" ? null : nowIso }, 200, adminCorsHeaders);
    }

    const nextStatus =
      action === "restore" ? (targetType === "comment" ? "active" : "open") :
      action === "hide" ? "hidden" :
      action === "delete" ? "deleted" :
      (action === "fulfill" && targetType === "request") ? "fulfilled" :
      "";
    if (!nextStatus) return jsonResponse({ error: "Invalid moderation action" }, 400, adminCorsHeaders);

    const res = await env.DB.prepare(
      `UPDATE ${table} SET status = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`
    ).bind(nextStatus, nowIso, nowIso, id).run();
    if (Number(res?.meta?.changes || 0) === 0) {
      return jsonResponse({ error: "Item not found" }, 404, adminCorsHeaders);
    }
    if (targetType === "comment" && nextStatus === "deleted") {
      try {
        await env.DB.prepare("DELETE FROM community_media WHERE comment_id = ?").bind(id).run();
      } catch (_) {}
    }
    return jsonResponse({ success: true, targetType, targetId: id, status: nextStatus }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Moderation update failed" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityPost(request, env, adminCorsHeaders) {
  invalidateIsolateReadCache(env, "community_");
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);

  const parsed = await readBoundedJson(request, 240_000);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }

  const subjectCode = String(parsed.payload.subjectCode || "").trim().toUpperCase();
  if (!isValidCommunitySubject(subjectCode)) {
    return jsonResponse({ error: "Valid subjectCode (course code or GENERAL/TOOLKIT/SHS/REVIEWS) is required" }, 400, adminCorsHeaders);
  }
  const isReply = typeof parsed.payload.parentId === "string" && parsed.payload.parentId.trim().length > 0;
  const metaCheck = sanitizeThreadTitleAndFlair(parsed.payload.title, parsed.payload.flair, { isReply, isMaintainer: true });
  if (!metaCheck.ok) {
    return jsonResponse({ error: metaCheck.error }, 400, adminCorsHeaders);
  }
  const hasMediaPayload = parsed.payload.media !== undefined && parsed.payload.media !== null;
  const cleanBody = sanitizeCommunityText(parsed.payload.body, {
    minLen: (hasMediaPayload || Boolean(metaCheck.title)) ? 0 : 1,
    maxLen: 1000,
    fieldName: "Comment",
    allowEmpty: hasMediaPayload || Boolean(metaCheck.title)
  });
  if (!cleanBody.ok) {
    return jsonResponse({ error: cleanBody.error }, 400, adminCorsHeaders);
  }

  let parentId = null;
  let rootId = null;
  let depth = 0;

  try {
    const mediaPrep = await validateAndPrepareCommentMedia(parsed.payload.media, {
      autoApprove: "approved",
      env,
      request,
      guestHash: "maintainer_official"
    });
    if (!mediaPrep.ok) {
      return jsonResponse({ error: mediaPrep.error }, mediaPrep.status || 400, adminCorsHeaders);
    }
    const media = mediaPrep.media;

    if (typeof parsed.payload.parentId === "string" && parsed.payload.parentId.trim()) {
      const cleanPid = parsed.payload.parentId.trim();
      const parentRow = await env.DB.prepare(
        "SELECT id, subject_code, root_id, depth, status FROM community_comments WHERE id = ?"
      ).bind(cleanPid).first();
      if (!parentRow || parentRow.subject_code !== subjectCode || parentRow.status !== "active") {
        return jsonResponse({ error: "Parent comment not found" }, 404, adminCorsHeaders);
      }
      parentId = parentRow.id;
      rootId = parentRow.root_id || parentRow.id;
      depth = Math.min(COMMUNITY_MAX_COMMENT_DEPTH, Number(parentRow.depth || 0) + 1);
    }

    const id = `c_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (!rootId) rootId = id;
    const isPinned = !parentId && Boolean(parsed.payload.pinned) ? 1 : 0;
    const nowIso = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO community_comments
       (id, subject_code, parent_id, root_id, depth, title, flair, body, guest_hash, guest_nickname, user_id, upvotes, flag_count, status, created_at, updated_at,
        is_pinned, reviewed_at, media_type, media_url, media_id, media_status, media_alt, media_width, media_height)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'maintainer_official', 'AMAES Maintainer', 'maintainer_official', 1, 0, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, subjectCode, parentId, rootId, depth, metaCheck.title, metaCheck.flair, cleanBody.value, nowIso, nowIso,
      isPinned, nowIso,
      media ? media.type : "",
      media ? media.url : "",
      media ? media.mediaId : "",
      media ? media.status : "none",
      media ? media.alt : "",
      media ? media.width : 0,
      media ? media.height : 0
    ).run();

    if (media && media.uploadRecord) {
      await env.DB.prepare(
        `INSERT INTO community_media (id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        media.uploadRecord.id,
        id,
        media.uploadRecord.mimeType,
        media.uploadRecord.sizeBytes,
        media.uploadRecord.width,
        media.uploadRecord.height,
        media.uploadRecord.dataBase64,
        media.uploadRecord.status,
        nowIso
      ).run();
    }

    const publicMedia = media ? formatPublicCommentMedia({
      media_type: media.type,
      media_url: media.url,
      media_status: media.status,
      media_alt: media.alt,
      media_width: media.width,
      media_height: media.height
    }, { isOwn: true }) : null;

    return jsonResponse({
      success: true,
      comment: {
        id,
        subjectCode,
        parentId,
        rootId,
        depth,
        isPinned: isPinned === 1,
        ...(metaCheck.title ? { title: metaCheck.title } : {}),
        ...(metaCheck.flair ? { flair: metaCheck.flair } : {}),
        removed: false,
        body: cleanBody.value,
        ...(publicMedia ? { media: publicMedia } : {}),
        nickname: "AMAES Maintainer",
        authorRole: "maintainer",
        upvotes: 1,
        createdAt: nowIso
      }
    }, 201, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to publish maintainer post" }, 503, adminCorsHeaders);
  }
}

async function handleAdminGetMedia(request, env, adminCorsHeaders, mediaId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const row = await env.DB.prepare(
      "SELECT id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at FROM community_media WHERE id = ?"
    ).bind(mediaId).first();
    if (!row) return jsonResponse({ error: "Media not found" }, 404, adminCorsHeaders);
    return jsonResponse({
      id: row.id,
      commentId: row.comment_id,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes || 0),
      width: Number(row.width || 0),
      height: Number(row.height || 0),
      status: row.status,
      createdAt: row.created_at,
      dataBase64: row.data_base64
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to fetch media" }, 503, adminCorsHeaders);
  }
}

async function buildAdminSafetySnapshot(env) {
  const safety = await getCommunitySafetyState(env, { bypassCache: true });
  let mediaBytes = 0;
  let inboxBytes = 0;
  let pendingMediaCount = 0;
  let flaggedCount = 0;
  let unreviewedCommentsCount = 0;
  let unreviewedRequestsCount = 0;
  let pendingSubmissionsCount = 0;
  let hiddenCount = 0;
  let archivedCount = 0;
  let deletedCount = 0;
  let unreadMessagesCount = 0;
  try {
    const mRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM community_media"
    ).first();
    mediaBytes = Number(mRow?.total_bytes || 0);
  } catch (_) {}
  try {
    const iRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM portal_submission_files WHERE chunk_index = 0"
    ).first();
    inboxBytes = Number(iRow?.total_bytes || 0);
  } catch (_) {}
  try {
    const cRow = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM community_comments WHERE media_status IN ('pending', 'unreviewed') AND status != 'deleted') AS pending_media,
        (SELECT COUNT(*) FROM community_comments WHERE flag_count > 0 AND status = 'active') AS flagged_comments,
        (SELECT COUNT(*) FROM course_requests WHERE flag_count > 0 AND status != 'deleted' AND status != 'hidden') AS flagged_requests,
        (SELECT COUNT(*) FROM community_comments WHERE reviewed_at IS NULL AND status = 'active') AS unreviewed_comments,
        (SELECT COUNT(*) FROM course_requests WHERE reviewed_at IS NULL AND status != 'deleted' AND status != 'hidden') AS unreviewed_requests,
        (SELECT COUNT(*) FROM portal_answer_submissions WHERE status = 'pending') AS pending_submissions,
        (SELECT COUNT(*) FROM community_comments WHERE status = 'hidden') AS hidden_comments,
        (SELECT COUNT(*) FROM course_requests WHERE status = 'hidden') AS hidden_requests,
        (SELECT COUNT(*) FROM community_comments WHERE status = 'active' AND reviewed_at IS NOT NULL AND media_status NOT IN ('pending', 'unreviewed') AND flag_count = 0) AS archived_comments,
        (SELECT COUNT(*) FROM course_requests WHERE status != 'deleted' AND status != 'hidden' AND reviewed_at IS NOT NULL AND flag_count = 0) AS archived_requests,
        (SELECT COUNT(*) FROM portal_answer_submissions WHERE status IN ('approved', 'merged', 'rejected')) AS archived_submissions,
        (SELECT COUNT(*) FROM community_comments WHERE status = 'deleted') AS deleted_comments,
        (SELECT COUNT(*) FROM course_requests WHERE status = 'deleted') AS deleted_requests`
    ).first();
    pendingMediaCount = Number(cRow?.pending_media || 0);
    flaggedCount = Number(cRow?.flagged_comments || 0) + Number(cRow?.flagged_requests || 0);
    unreviewedCommentsCount = Number(cRow?.unreviewed_comments || 0);
    unreviewedRequestsCount = Number(cRow?.unreviewed_requests || 0);
    pendingSubmissionsCount = Number(cRow?.pending_submissions || 0);
    hiddenCount = Number(cRow?.hidden_comments || 0) + Number(cRow?.hidden_requests || 0);
    archivedCount = Number(cRow?.archived_comments || 0) + Number(cRow?.archived_requests || 0) + Number(cRow?.archived_submissions || 0);
    deletedCount = Number(cRow?.deleted_comments || 0) + Number(cRow?.deleted_requests || 0);
  } catch (_) {}
  try {
    const dmRow = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM maintainer_messages WHERE status = 'unread') AS unread_messages,
        (SELECT COUNT(*) FROM maintainer_messages WHERE status = 'replied') AS replied_messages,
        (SELECT COUNT(*) FROM maintainer_messages WHERE status = 'archived') AS archived_messages,
        (SELECT COUNT(*) FROM maintainer_messages WHERE status = 'deleted') AS deleted_messages`
    ).first();
    unreadMessagesCount = Number(dmRow?.unread_messages || 0);
    archivedCount += Number(dmRow?.archived_messages || 0);
    deletedCount += Number(dmRow?.deleted_messages || 0);
  } catch (_) {}

  return {
    safety: {
      day: safety.day,
      communityReadOnly: safety.communityReadOnly,
      manualPaused: safety.manualPaused,
      autoPaused: safety.autoPaused,
      requireImagePreApproval: safety.requireImagePreApproval,
      pauseReason: safety.pauseReason,
      dailyWrites: safety.dailyWrites,
      dailyWriteCap: safety.dailyWriteCap,
      mediaBytes,
      mediaCapBytes: COMMUNITY_MEDIA_GLOBAL_CAP_BYTES,
      inboxBytes,
      inboxCapBytes: SUBMISSION_GLOBAL_INBOX_CAP_BYTES
    },
    counts: {
      pendingMedia: pendingMediaCount,
      flagged: flaggedCount,
      unreviewedComments: unreviewedCommentsCount,
      unreviewedRequests: unreviewedRequestsCount,
      pendingSubmissions: pendingSubmissionsCount,
      unreadMessages: unreadMessagesCount,
      hidden: hiddenCount,
      archived: archivedCount,
      deleted: deletedCount
    }
  };
}

async function handleAdminCommunityHealth(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const snapshot = await buildAdminSafetySnapshot(env);
    return jsonResponse({
      generatedAt: new Date().toISOString(),
      ...snapshot
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to read safety status" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityPause(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const parsed = await readBoundedJson(request, 2048);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const paused = Boolean(parsed.payload.paused);
  const reason = typeof parsed.payload.reason === "string"
    ? parsed.payload.reason.replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 200)
    : "";
  const now = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO feature_flags (key, value, updated_at)
       VALUES ('communityReadOnly', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(paused ? "true" : "false", now).run();
    await env.DB.prepare(
      `INSERT INTO feature_flags (key, value, updated_at)
       VALUES ('communityPauseReason', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(paused ? reason : "", now).run();
    invalidateCommunitySafetyCache(env);
    const snapshot = await buildAdminSafetySnapshot(env);
    return jsonResponse({ success: true, ...snapshot }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to update pause state" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunitySettings(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const parsed = await readBoundedJson(request, 2048);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const now = Date.now();
  try {
    if (typeof parsed.payload.requireImagePreApproval === "boolean") {
      await env.DB.prepare(
        `INSERT INTO feature_flags (key, value, updated_at)
         VALUES ('requireImagePreApproval', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).bind(parsed.payload.requireImagePreApproval ? "true" : "false", now).run();
    } else {
      return jsonResponse({ error: "requireImagePreApproval boolean is required" }, 400, adminCorsHeaders);
    }
    invalidateCommunitySafetyCache(env);
    const snapshot = await buildAdminSafetySnapshot(env);
    return jsonResponse({ success: true, ...snapshot }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to update community settings" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityReviewAck(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const parsed = await readBoundedJson(request, 8192);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const rawItems = Array.isArray(parsed.payload.items) ? parsed.payload.items.slice(0, 25) : [];
  if (rawItems.length === 0) {
    return jsonResponse({ error: "items array is required" }, 400, adminCorsHeaders);
  }
  const nowIso = new Date().toISOString();
  let archivedCount = 0;
  try {
    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const targetType = String(item.targetType || "").trim();
      const targetId = String(item.targetId || "").trim();
      if (!targetId) continue;
      if (targetType === "comment") {
        // Safety guard: never auto-archive comments that still have pending/unreviewed guest media or active flags
        const res = await env.DB.prepare(
          `UPDATE community_comments
           SET reviewed_at = ?, updated_at = ?
           WHERE id = ? AND reviewed_at IS NULL AND media_status NOT IN ('pending', 'unreviewed') AND flag_count = 0 AND status = 'active'`
        ).bind(nowIso, nowIso, targetId).run();
        archivedCount += Number(res?.meta?.changes || 0);
      } else if (targetType === "request") {
        const res = await env.DB.prepare(
          `UPDATE course_requests
           SET reviewed_at = ?, updated_at = ?
           WHERE id = ? AND reviewed_at IS NULL AND flag_count = 0 AND status IN ('open', 'fulfilled')`
        ).bind(nowIso, nowIso, targetId).run();
        archivedCount += Number(res?.meta?.changes || 0);
      } else if (targetType === "message") {
        const res = await env.DB.prepare(
          `UPDATE maintainer_messages
           SET status = 'archived', reviewed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'unread'`
        ).bind(nowIso, nowIso, targetId).run();
        archivedCount += Number(res?.meta?.changes || 0);
      }
    }
    return jsonResponse({ success: true, archivedCount, reviewedAt: nowIso }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to archive reviewed items" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityThread(request, env, adminCorsHeaders, rootId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const res = await env.DB.prepare(
      `SELECT id, subject_code, parent_id, root_id, depth, body, guest_hash, guest_nickname, user_id,
              upvotes, flag_count, status, is_pinned, reviewed_at,
              media_type, media_url, media_id, media_status, media_alt, media_width, media_height, created_at
       FROM community_comments
       WHERE root_id = ? OR id = ?
       ORDER BY created_at ASC
       LIMIT 200`
    ).bind(rootId, rootId).all();
    const comments = (res?.results || []).map((row) => ({
      id: row.id,
      subjectCode: row.subject_code,
      parentId: row.parent_id || null,
      rootId: row.root_id || row.id,
      depth: Number(row.depth || 0),
      body: row.body,
      nickname: row.guest_nickname,
      authorRole: resolveCommentAuthorRole(row),
      upvotes: Number(row.upvotes || 0),
      flagCount: Number(row.flag_count || 0),
      status: row.status,
      isPinned: Number(row.is_pinned || 0) === 1,
      reviewedAt: row.reviewed_at || null,
      media: row.media_type ? {
        type: row.media_type,
        url: row.media_url || "",
        mediaId: row.media_id || "",
        status: row.media_status || "none",
        alt: row.media_alt || "",
        width: Number(row.media_width || 0),
        height: Number(row.media_height || 0)
      } : null,
      createdAt: row.created_at
    }));
    return jsonResponse({ rootId, total: comments.length, comments }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to load thread replies" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityModFeed(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);

  const url = new URL(request.url);
  const rawFilter = String(url.searchParams.get("filter") || "pending").trim().toLowerCase();
  const filter = ["pending", "messages", "media", "flagged", "submissions", "hidden", "archived", "deleted", "all"].includes(rawFilter)
    ? rawFilter
    : "pending";
  const cursor = String(url.searchParams.get("cursor") || "").trim();
  const limit = Math.min(30, Math.max(5, parseInt(url.searchParams.get("limit") || "12", 10) || 12));

  try {
    const items = [];
    const cursorClause = cursor ? " AND created_at < ?" : "";
    const cursorBinds = cursor ? [cursor] : [];

    if (filter !== "submissions" && filter !== "messages") {
      let commentWhere = "status != 'deleted'";
      if (filter === "pending") {
        commentWhere = "status = 'active' AND (reviewed_at IS NULL OR media_status IN ('pending', 'unreviewed') OR flag_count > 0)";
      } else if (filter === "media") {
        commentWhere = "status != 'deleted' AND media_status IN ('pending', 'unreviewed')";
      } else if (filter === "flagged") {
        commentWhere = "status = 'active' AND flag_count > 0";
      } else if (filter === "hidden") {
        commentWhere = "status = 'hidden'";
      } else if (filter === "archived") {
        commentWhere = "status = 'active' AND reviewed_at IS NOT NULL AND media_status NOT IN ('pending', 'unreviewed') AND flag_count = 0";
      } else if (filter === "deleted") {
        commentWhere = "status = 'deleted'";
      } else if (filter === "all") {
        commentWhere = "1 = 1";
      }

      const cRes = await env.DB.prepare(
        `SELECT id, subject_code, parent_id, root_id, depth, title, flair, body, guest_hash, guest_nickname, user_id,
                upvotes, flag_count, status, is_pinned, reviewed_at,
                media_type, media_url, media_id, media_status, media_alt, media_width, media_height, created_at
         FROM community_comments
         WHERE ${commentWhere}${cursorClause}
         ORDER BY created_at DESC
         LIMIT ?`
      ).bind(...cursorBinds, limit).all();

      const cRows = Array.isArray(cRes?.results) ? cRes.results : [];
      const parentIds = Array.from(new Set(cRows.map((r) => r.parent_id).filter(Boolean)));
      const rootIds = Array.from(new Set(cRows.map((r) => r.root_id || r.id).filter(Boolean)));

      const parentMap = new Map();
      for (const pid of parentIds) {
        const pRow = await env.DB.prepare(
          "SELECT id, guest_nickname, body FROM community_comments WHERE id = ?"
        ).bind(pid).first();
        if (pRow) parentMap.set(pid, { id: pRow.id, nickname: pRow.guest_nickname, body: String(pRow.body || "").slice(0, 160) });
      }
      const replyCountMap = new Map();
      for (const rid of rootIds) {
        const cntRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM community_comments WHERE root_id = ? AND id != ? AND status != 'deleted'"
        ).bind(rid, rid).first();
        replyCountMap.set(rid, Number(cntRow?.cnt || 0));
      }

      for (const row of cRows) {
        const rid = row.root_id || row.id;
        items.push({
          itemType: "comment",
          id: row.id,
          subjectCode: row.subject_code,
          parentId: row.parent_id || null,
          rootId: rid,
          depth: Number(row.depth || 0),
          parentPreview: row.parent_id ? (parentMap.get(row.parent_id) || null) : null,
          replyCount: replyCountMap.get(rid) || 0,
          ...(row.title ? { title: row.title } : {}),
          ...(row.flair ? { flair: row.flair } : {}),
          body: row.body,
          nickname: row.guest_nickname,
          authorRole: resolveCommentAuthorRole(row),
          upvotes: Number(row.upvotes || 0),
          flagCount: Number(row.flag_count || 0),
          status: row.status,
          isPinned: Number(row.is_pinned || 0) === 1,
          reviewedAt: row.reviewed_at || null,
          canAutoArchive: row.status === "active" && row.media_status !== "pending" && row.media_status !== "unreviewed" && Number(row.flag_count || 0) === 0 && !row.reviewed_at,
          media: row.media_type ? {
            type: row.media_type,
            url: row.media_url || "",
            mediaId: row.media_id || "",
            status: row.media_status || "none",
            alt: row.media_alt || "",
            width: Number(row.media_width || 0),
            height: Number(row.media_height || 0)
          } : null,
          createdAt: row.created_at
        });
      }
    }

    if (filter === "pending" || filter === "flagged" || filter === "hidden" || filter === "archived" || filter === "deleted" || filter === "all") {
      let reqWhere = "status != 'deleted'";
      if (filter === "pending") {
        reqWhere = "status != 'deleted' AND status != 'hidden' AND (reviewed_at IS NULL OR flag_count > 0)";
      } else if (filter === "flagged") {
        reqWhere = "status != 'deleted' AND status != 'hidden' AND flag_count > 0";
      } else if (filter === "hidden") {
        reqWhere = "status = 'hidden'";
      } else if (filter === "archived") {
        reqWhere = "status != 'deleted' AND status != 'hidden' AND reviewed_at IS NOT NULL AND flag_count = 0";
      } else if (filter === "deleted") {
        reqWhere = "status = 'deleted'";
      } else if (filter === "all") {
        reqWhere = "1 = 1";
      }
      const rRes = await env.DB.prepare(
        `SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, flag_count, status, reviewed_at, created_at
         FROM course_requests
         WHERE ${reqWhere}${cursorClause}
         ORDER BY created_at DESC
         LIMIT ?`
      ).bind(...cursorBinds, limit).all();
      for (const row of rRes?.results || []) {
        items.push({
          itemType: "request",
          id: row.id,
          subjectCode: row.subject_code,
          subjectTitle: row.subject_title,
          body: row.note || "",
          nickname: row.guest_nickname,
          upvotes: Number(row.upvotes || 0),
          flagCount: Number(row.flag_count || 0),
          status: row.status,
          reviewedAt: row.reviewed_at || null,
          canAutoArchive: (row.status === "open" || row.status === "fulfilled") && Number(row.flag_count || 0) === 0 && !row.reviewed_at,
          createdAt: row.created_at
        });
      }
    }

    if (filter === "pending" || filter === "submissions" || filter === "archived" || filter === "all") {
      let subWhere = "status = 'pending'";
      if (filter === "archived") subWhere = "status IN ('approved', 'merged', 'rejected')";
      else if (filter === "all") subWhere = "1 = 1";
      const sRes = await env.DB.prepare(
        `SELECT id, subject_code, subject_title, level, format, notes, question_count, attachment_count, attachment_bytes,
                guest_nickname, status, review_note, raw_text, created_at, reviewed_at
         FROM portal_answer_submissions
         WHERE ${subWhere}${cursorClause}
         ORDER BY created_at DESC
         LIMIT ?`
      ).bind(...cursorBinds, limit).all();
      for (const row of sRes?.results || []) {
        let attachments = [];
        if (Number(row.attachment_count || 0) > 0 && Number(row.attachment_bytes || 0) > 0) {
          const fRes = await env.DB.prepare(
            "SELECT id, file_name, mime_type, size_bytes FROM portal_submission_files WHERE submission_id = ? AND chunk_index = 0 ORDER BY created_at ASC"
          ).bind(row.id).all();
          attachments = (fRes?.results || []).map((f) => ({
            fileId: f.id,
            fileName: f.file_name,
            mimeType: f.mime_type,
            sizeBytes: Number(f.size_bytes || 0)
          }));
        }
        items.push({
          itemType: "submission",
          id: row.id,
          subjectCode: row.subject_code,
          subjectTitle: row.subject_title,
          level: row.level,
          format: row.format,
          body: row.notes || "",
          rawTextPreview: String(row.raw_text || "").slice(0, 600),
          questionCount: Number(row.question_count || 0),
          attachmentCount: Number(row.attachment_count || 0),
          attachmentBytes: Number(row.attachment_bytes || 0),
          attachments,
          nickname: row.guest_nickname,
          status: row.status,
          reviewNote: row.review_note || "",
          reviewedAt: row.reviewed_at || null,
          canAutoArchive: false,
          createdAt: row.created_at
        });
      }
    }

    if (filter === "messages" || filter === "pending" || filter === "archived" || filter === "deleted" || filter === "all") {
      try {
        let dmWhere = "status = 'unread'";
        if (filter === "messages") dmWhere = "status IN ('unread', 'replied')";
        else if (filter === "archived") dmWhere = "status = 'archived'";
        else if (filter === "deleted") dmWhere = "status = 'deleted'";
        else if (filter === "all") dmWhere = "1 = 1";
        const dmCursorClause = cursor ? " AND COALESCE(NULLIF(last_message_at, ''), created_at) < ?" : "";
        const dmRes = await env.DB.prepare(
          `SELECT id, category, sender_label, contact_hint, page_path, message, status,
                  reply_count, last_sender, last_message_at, reviewed_at, created_at, updated_at
           FROM maintainer_messages
           WHERE ${dmWhere}${dmCursorClause}
           ORDER BY COALESCE(NULLIF(last_message_at, ''), created_at) DESC
           LIMIT ?`
        ).bind(...cursorBinds, limit).all();
        for (const row of dmRes?.results || []) {
          let replies = [];
          let filesByOwner = new Map();
          try {
            const fRes = await env.DB.prepare(
              `SELECT id, reply_id, file_name, mime_type, size_bytes, created_at
               FROM maintainer_ticket_files
               WHERE ticket_id = ? AND chunk_index = 0
               ORDER BY created_at ASC`
            ).bind(row.id).all();
            for (const f of fRes?.results || []) {
              const ownerKey = f.reply_id || row.id;
              if (!filesByOwner.has(ownerKey)) filesByOwner.set(ownerKey, []);
              filesByOwner.get(ownerKey).push({
                fileId: f.id,
                fileName: f.file_name,
                mimeType: f.mime_type,
                sizeBytes: Number(f.size_bytes || 0)
              });
            }
          } catch (_) {}
          try {
            const repRes = await env.DB.prepare(
              `SELECT id, sender_role, sender_label, body, created_at
               FROM maintainer_ticket_replies
               WHERE ticket_id = ?
               ORDER BY created_at ASC
               LIMIT 40`
            ).bind(row.id).all();
            replies = (repRes?.results || []).map((rep) => ({
              id: rep.id,
              senderRole: rep.sender_role === "maintainer" ? "maintainer" : "user",
              senderLabel: rep.sender_label || (rep.sender_role === "maintainer" ? "AMAES Maintainer" : "User"),
              body: rep.body || "",
              attachments: filesByOwner.get(rep.id) || [],
              createdAt: rep.created_at
            }));
          } catch (_) {}
          items.push({
            itemType: "message",
            id: row.id,
            subjectCode: "TICKET",
            category: row.category || "general",
            nickname: row.sender_label || "Anonymous",
            contactHint: row.contact_hint || "",
            pagePath: row.page_path || "",
            body: row.message || "",
            attachments: filesByOwner.get(row.id) || [],
            status: row.status,
            replyCount: Number(row.reply_count || replies.length),
            lastSender: row.last_sender || "user",
            lastMessageAt: row.last_message_at || row.created_at,
            replies,
            reviewedAt: row.reviewed_at || null,
            canAutoArchive: false,
            createdAt: row.last_message_at || row.created_at,
            openedAt: row.created_at
          });
        }
      } catch (_) {}
    }

    // Prioritize pending/unreviewed guest images, unread takedown tickets & flagged items on first page, then newest first
    items.sort((a, b) => {
      if (filter === "pending") {
        const pa = (a.media && (a.media.status === "pending" || a.media.status === "unreviewed")) ? 3
          : (a.itemType === "message" && a.category === "takedown") ? 3
          : ((a.flagCount || 0) > 0 || a.itemType === "message") ? 2
          : (a.itemType === "submission" ? 1 : 0);
        const pb = (b.media && (b.media.status === "pending" || b.media.status === "unreviewed")) ? 3
          : (b.itemType === "message" && b.category === "takedown") ? 3
          : ((b.flagCount || 0) > 0 || b.itemType === "message") ? 2
          : (b.itemType === "submission" ? 1 : 0);
        if (pa !== pb) return pb - pa;
      } else if (filter === "messages") {
        const ua = a.status === "unread" ? 1 : 0;
        const ub = b.status === "unread" ? 1 : 0;
        if (ua !== ub) return ub - ua;
      }
      return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
    });

    const pageItems = items.slice(0, limit);
    const nextCursor = pageItems.length >= limit
      ? pageItems[pageItems.length - 1].createdAt
      : null;
    const snapshot = await buildAdminSafetySnapshot(env);

    return jsonResponse({
      filter,
      items: pageItems,
      nextCursor,
      ...snapshot
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to load moderation feed" }, 503, adminCorsHeaders);
  }
}

async function handleAdminCommunityBackup(request, env, adminCorsHeaders) {
  const exportAuth = verifyExportSecret(request, env);
  if (!exportAuth.ok) {
    const modAuth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
    if (!modAuth.ok) return modAuth.response;
  }
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    // Sanitized JSON-only backup: ZERO guest_hash, ZERO secrets, ZERO binary blobs.
    const [commentsRes, requestsRes, statsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT id, subject_code, parent_id, root_id, depth, title, flair, body, guest_nickname, user_id, upvotes,
                status, is_pinned, media_type, media_url, media_status, media_alt, created_at, updated_at
         FROM community_comments
         WHERE status != 'deleted'
         ORDER BY created_at ASC
         LIMIT 5000`
      ).all(),
      env.DB.prepare(
        `SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at, updated_at
         FROM course_requests
         WHERE status != 'deleted'
         ORDER BY created_at ASC
         LIMIT 2000`
      ).all(),
      env.DB.prepare(
        `SELECT month, metric_type, metric_key, views, updated_at
         FROM portal_monthly_stats
         ORDER BY month ASC, metric_type ASC, metric_key ASC
         LIMIT 10000`
      ).all()
    ]);

    return jsonResponse({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      privacyNote: "Sanitized community backup: contains no IP addresses, no guest_hash identifiers, no secrets, and no binary uploads.",
      counts: {
        comments: (commentsRes?.results || []).length,
        requests: (requestsRes?.results || []).length,
        portalStatsRows: (statsRes?.results || []).length
      },
      comments: (commentsRes?.results || []).map((r) => ({
        id: r.id,
        subjectCode: r.subject_code,
        parentId: r.parent_id || null,
        rootId: r.root_id || r.id,
        depth: Number(r.depth || 0),
        title: r.title || "",
        flair: r.flair || "",
        body: r.body,
        nickname: r.guest_nickname,
        authorRole: resolveCommentAuthorRole(r),
        upvotes: Number(r.upvotes || 0),
        status: r.status,
        isPinned: Number(r.is_pinned || 0) === 1,
        mediaType: r.media_type || "",
        mediaUrl: r.media_status === "approved" ? (r.media_url || "") : "",
        mediaStatus: r.media_status || "none",
        mediaAlt: r.media_alt || "",
        createdAt: r.created_at,
        updatedAt: r.updated_at
      })),
      requests: (requestsRes?.results || []).map((r) => ({
        id: r.id,
        subjectCode: r.subject_code,
        subjectTitle: r.subject_title,
        note: r.note || "",
        nickname: r.guest_nickname,
        upvotes: Number(r.upvotes || 0),
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      })),
      portalMonthlyStats: statsRes?.results || []
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to build community backup" }, 503, adminCorsHeaders);
  }
}

function decodeBase64Strict(b64) {
  if (typeof b64 !== "string") return null;
  const clean = b64.replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch (_) {
    return null;
  }
}

function encodeBase64Bytes(bytes) {
  let bin = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    for (let j = 0; j < slice.length; j += 1) {
      bin += String.fromCharCode(slice[j]);
    }
  }
  return btoa(bin);
}

function verifyAttachmentMagicBytes(bytes, mimeType) {
  if (!bytes || bytes.length < 12) return false;
  if (mimeType === "image/png") {
    return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
  }
  if (mimeType === "image/jpeg") {
    return bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF;
  }
  if (mimeType === "image/webp") {
    return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  if (mimeType === "application/pdf") {
    return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2D;
  }
  return false;
}

function sanitizeSubmissionQaList(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const question = String(item.question || "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1500);
    const answer = String(item.answer || "")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
    const choices = sanitizeRelayOptionList(item.choices, 12);
    const wrongAnswers = sanitizeRelayOptionList(item.wrongAnswers, 12);
    if (!question || question.length < 4) continue;
    if (!answer && wrongAnswers.length === 0) continue;
    if (RELAY_XSS_RE.test(question) || RELAY_XSS_RE.test(answer)) continue;
    if (COMMUNITY_BANNED_BRAND_RE.test(question) || COMMUNITY_BANNED_BRAND_RE.test(answer)) continue;
    const dedupeKey = `${question.toLowerCase()}\0${answer.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      question,
      answer,
      ...(choices.length > 0 ? { choices } : {}),
      ...(wrongAnswers.length > 0 ? { wrongAnswers } : {}),
      ...(item.verified === true && answer ? { verified: true } : {}),
      evidenceType: item.evidenceType === "moodle_review_html" ? "moodle_review_html" : "portal_contribution"
    });
    if (out.length >= 250) break;
  }
  return out;
}

const CONTACT_ALLOWED_CATEGORIES = new Set([
  "general",
  "bug",
  "wrong_answer",
  "takedown",
  "feedback",
  "other"
]);

function sanitizeContactField(raw, { minLen = 0, maxLen = 1500, fieldName = "Message", allowEmpty = false }) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, error: `${fieldName} is required` };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: `${fieldName} must be plain text` };
  }
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!cleaned) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, error: `${fieldName} cannot be empty` };
  }
  if (cleaned.length < minLen) {
    return { ok: false, error: `${fieldName} must be at least ${minLen} characters` };
  }
  if (cleaned.length > maxLen) {
    return { ok: false, error: `${fieldName} must be at most ${maxLen} characters` };
  }
  if (COMMUNITY_HTML_TAG_RE.test(cleaned) || RELAY_XSS_RE.test(cleaned)) {
    return { ok: false, error: `${fieldName} must be plain text without HTML or scripts` };
  }
  return { ok: true, value: cleaned };
}

const CONTACT_MAX_REPLIES_PER_TICKET = 30;
const CONTACT_MAX_FILES_PER_TICKET = 10;
const CONTACT_MAX_ATTACHMENTS = 2;
const CONTACT_MAX_FILE_BYTES = 1_200_000;
const CONTACT_MAX_TOTAL_FILE_BYTES = 1_500_000;
const CONTACT_GLOBAL_FILES_CAP_BYTES = 100 * 1024 * 1024;
const CONTACT_ALLOWED_MIMES = new Set([
  "image/webp",
  "image/png",
  "image/jpeg",
  "application/pdf",
  "text/plain",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
]);

function verifyTicketAttachmentMagicBytes(bytes, mimeType) {
  if (!bytes || bytes.length === 0) return false;
  if (mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp" || mimeType === "application/pdf") {
    return verifyAttachmentMagicBytes(bytes, mimeType);
  }
  if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4B && (bytes[2] === 0x03 || bytes[2] === 0x05);
  }
  if (mimeType === "text/plain") {
    const sampleLen = Math.min(bytes.length, 4096);
    for (let i = 0; i < sampleLen; i += 1) {
      if (bytes[i] === 0x00) return false;
    }
    return true;
  }
  return false;
}

function decodeTicketAttachments(rawAttachments) {
  const list = Array.isArray(rawAttachments) ? rawAttachments : [];
  if (list.length > CONTACT_MAX_ATTACHMENTS) {
    return { ok: false, status: 400, error: `Maximum ${CONTACT_MAX_ATTACHMENTS} attachments per message.` };
  }
  const decoded = [];
  let totalBytes = 0;
  for (const att of list) {
    if (!att || typeof att !== "object" || Array.isArray(att)) {
      return { ok: false, status: 400, error: "Invalid attachment entry" };
    }
    const mimeType = String(att.mimeType || "").trim().toLowerCase();
    if (!CONTACT_ALLOWED_MIMES.has(mimeType)) {
      return { ok: false, status: 400, error: "Only PNG, JPEG, WebP images, PDF, DOCX, and TXT documents are supported." };
    }
    const fileName = String(att.fileName || "attachment")
      .replace(/[^a-zA-Z0-9._ -]/g, "_")
      .trim()
      .slice(0, 120) || "attachment";
    const bytes = decodeBase64Strict(att.dataBase64);
    if (!bytes || bytes.length === 0) {
      return { ok: false, status: 400, error: `Attachment "${fileName}" is empty or invalid.` };
    }
    if (bytes.length > CONTACT_MAX_FILE_BYTES) {
      return { ok: false, status: 413, error: `Attachment "${fileName}" exceeds the 1.2 MB per-file limit.` };
    }
    if (!verifyTicketAttachmentMagicBytes(bytes, mimeType)) {
      return { ok: false, status: 400, error: `Attachment "${fileName}" does not match its declared file type.` };
    }
    totalBytes += bytes.length;
    if (totalBytes > CONTACT_MAX_TOTAL_FILE_BYTES) {
      return { ok: false, status: 413, error: "Total attachments exceed the 1.5 MB limit per message." };
    }
    decoded.push({ fileName, mimeType, bytes });
  }
  return { ok: true, decoded, totalBytes };
}

async function storeTicketAttachments(env, ticketId, replyId, decodedAttachments, nowIso) {
  const savedMeta = [];
  if (!decodedAttachments || decodedAttachments.length === 0) return savedMeta;
  for (const att of decodedAttachments) {
    const fileId = `tf_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const totalChunks = Math.max(1, Math.ceil(att.bytes.length / SUBMISSION_CHUNK_BINARY_BYTES));
    for (let c = 0; c < totalChunks; c += 1) {
      const start = c * SUBMISSION_CHUNK_BINARY_BYTES;
      const end = Math.min(att.bytes.length, start + SUBMISSION_CHUNK_BINARY_BYTES);
      const chunkB64 = encodeBase64Bytes(att.bytes.subarray(start, end));
      await env.DB.prepare(
        `INSERT INTO maintainer_ticket_files
         (id, ticket_id, reply_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        fileId,
        ticketId,
        replyId || "",
        att.fileName,
        att.mimeType,
        att.bytes.length,
        c,
        totalChunks,
        chunkB64,
        nowIso
      ).run();
    }
    savedMeta.push({
      fileId,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.bytes.length
    });
  }
  return savedMeta;
}

async function loadTicketFilePayload(env, ticketId, fileId) {
  const fRes = await env.DB.prepare(
    `SELECT id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64
     FROM maintainer_ticket_files
     WHERE ticket_id = ? AND id = ?
     ORDER BY chunk_index ASC`
  ).bind(ticketId, fileId).all();
  const chunks = Array.isArray(fRes?.results) ? fRes.results : [];
  if (chunks.length === 0) return null;
  const parts = [];
  let totalLen = 0;
  for (const ch of chunks) {
    const b = decodeBase64Strict(ch.data_base64);
    if (!b) return null;
    parts.push(b);
    totalLen += b.length;
  }
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    merged.set(p, offset);
    offset += p.length;
  }
  return {
    fileId: chunks[0].id,
    fileName: chunks[0].file_name,
    mimeType: chunks[0].mime_type,
    sizeBytes: totalLen,
    dataBase64: encodeBase64Bytes(merged)
  };
}
const CONTACT_EMAIL_RE = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[a-zA-Z]{2,24}$/;
const CONTACT_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()]+/gi;
const CONTACT_SPAM_SHORTENER_RE = /\b(?:bit\.ly|tinyurl\.com|t\.me|wa\.me|shorturl\.at|cutt\.ly|rb\.gy)\//i;
const CONTACT_SPAM_PHRASE_RE = /\b(?:buy\s+followers|seo\s+services?|backlinks?|crypto\s+signals?|forex\s+profit|binary\s+options?|online\s+casino|slot\s+bonus|betting\s+tips?|double\s+your\s+btc|guaranteed\s+profit|whatsapp\s+me|dm\s+me\s+on\s+telegram|viagra|cialis|onlyfans|adult\s+dating|escort\s+services?|click\s+here\s+to\s+win|you\s+have\s+won|instant\s+loan\s+approved)\b/i;
const CONTACT_REPEATED_CHAR_RE = /([a-zA-Z0-9])\1{7,}/;
const CONTACT_RECENT_HASHES = new Map();

function sanitizeOptionalEmail(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: "" };
  if (typeof raw !== "string") return { ok: false, error: "Email must be plain text" };
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!cleaned) return { ok: true, value: "" };
  if (cleaned.length > 120 || !CONTACT_EMAIL_RE.test(cleaned)) {
    return { ok: false, error: "Enter a valid email address or leave the email field blank." };
  }
  return { ok: true, value: cleaned };
}

function detectContactSpam(messageText, senderLabel = "") {
  const text = String(messageText || "").trim();
  const combined = `${senderLabel || ""} ${text}`.trim();

  const urls = combined.match(CONTACT_URL_RE) || [];
  if (urls.length > 2) {
    return { isSpam: true, reason: "Message contains too many links (maximum 2 links allowed)." };
  }
  if (CONTACT_SPAM_SHORTENER_RE.test(combined)) {
    return { isSpam: true, reason: "Shortened or promotional redirect links are blocked by the spam filter." };
  }
  if (CONTACT_SPAM_PHRASE_RE.test(combined)) {
    return { isSpam: true, reason: "Message was flagged by the spam filter. Remove promotional or spam keywords and try again." };
  }
  if (CONTACT_REPEATED_CHAR_RE.test(text)) {
    return { isSpam: true, reason: "Message contains excessive repeated characters." };
  }
  const nonWs = text.replace(/\s+/g, "").toLowerCase();
  if (nonWs.length >= 12) {
    const uniq = new Set(nonWs);
    if (uniq.size < 5) {
      return { isSpam: true, reason: "Message appears to be repetitive or invalid text." };
    }
  }
  const tokens = text.split(/\s+/);
  for (const tok of tokens) {
    if (tok.length > 80 && !/^https?:\/\//i.test(tok) && !/^www\./i.test(tok) && !tok.includes("/")) {
      return { isSpam: true, reason: "Message contains an unusually long unbroken string." };
    }
  }
  const letters = text.replace(/[^a-zA-Z]/g, "");
  if (letters.length >= 120) {
    const upper = letters.replace(/[^A-Z]/g, "").length;
    if (upper / letters.length > 0.92) {
      return { isSpam: true, reason: "Please avoid sending messages in all capital letters." };
    }
  }
  return { isSpam: false, reason: "" };
}

function checkDuplicateContactMessage(scopeKey, text) {
  const now = Date.now();
  const ttlMs = 15 * 60_000;
  for (const [k, exp] of CONTACT_RECENT_HASHES.entries()) {
    if (exp <= now) CONTACT_RECENT_HASHES.delete(k);
  }
  const norm = String(text || "").toLowerCase().replace(/\s+/g, " ").trim();
  const key = `${scopeKey}|${norm}`;
  if (CONTACT_RECENT_HASHES.has(key)) return true;
  if (CONTACT_RECENT_HASHES.size > 500) {
    const firstKey = CONTACT_RECENT_HASHES.keys().next().value;
    if (firstKey) CONTACT_RECENT_HASHES.delete(firstKey);
  }
  CONTACT_RECENT_HASHES.set(key, now + ttlMs);
  return false;
}

async function hashTicketAccessToken(ticketId, accessToken) {
  return hashOwnerToken(`ticket|${ticketId}|${accessToken}`);
}

async function verifyTicketAccess(env, ticketId, rawToken) {
  const token = String(rawToken || "").trim();
  if (!token || token.length < 24 || token.length > 160) return null;
  const row = await env.DB.prepare(
    `SELECT id, token_hash, category, sender_label, contact_hint, page_path, message, status,
            reply_count, last_sender, last_message_at, reviewed_at, created_at, updated_at
     FROM maintainer_messages
     WHERE id = ?`
  ).bind(ticketId).first();
  if (!row || !row.token_hash) return null;
  const expectedHash = await hashTicketAccessToken(ticketId, token);
  if (!timingSafeEqual(expectedHash, String(row.token_hash))) return null;
  return row;
}

async function handleCreateContactMessage(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Messaging database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;

  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ error: "Automated traffic is excluded" }, 403, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 2_300_000);
  if (parsed.tooLarge) return jsonResponse({ error: "Message with attachments is too large (max 1.5 MB total files)." }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  if (typeof payload.website === "string" && payload.website.trim() !== "") {
    return jsonResponse({ error: "Invalid submission" }, 400, corsHeaders);
  }
  if (payload.formOpenedAt !== undefined && payload.formOpenedAt !== null) {
    const openedMs = Number(payload.formOpenedAt);
    if (Number.isFinite(openedMs) && openedMs > 0 && (Date.now() - openedMs) < 1800) {
      return jsonResponse({ error: "Please take a moment before submitting your message." }, 400, corsHeaders);
    }
  }

  const ip = getRateLimitKey(request, "anon");
  // Allow either an already-verified guest session OR a fresh Turnstile verification token
  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    const tsToken = typeof payload.turnstileToken === "string" ? payload.turnstileToken.trim() : "";
    if (!tsToken) {
      return jsonResponse({ error: "Please complete the quick human check before sending.", requiresVerification: true }, 401, corsHeaders);
    }
    const verifyRes = await verifyTurnstileToken(tsToken, ip, env);
    if (!verifyRes.ok) {
      return jsonResponse({ error: verifyRes.error }, verifyRes.status, corsHeaders);
    }
  }

  const rawCategory = String(payload.category || "general").trim().toLowerCase();
  const category = CONTACT_ALLOWED_CATEGORIES.has(rawCategory) ? rawCategory : "general";

  const cleanMessage = sanitizeContactField(payload.message, { minLen: 10, maxLen: 1500, fieldName: "Message" });
  if (!cleanMessage.ok) return jsonResponse({ error: cleanMessage.error }, 400, corsHeaders);

  const cleanSender = sanitizeContactField(payload.senderLabel, { minLen: 0, maxLen: 60, fieldName: "Name or handle", allowEmpty: true });
  if (!cleanSender.ok) return jsonResponse({ error: cleanSender.error }, 400, corsHeaders);

  const rawEmail = payload.email !== undefined ? payload.email : payload.contactHint;
  const cleanEmail = sanitizeOptionalEmail(rawEmail);
  if (!cleanEmail.ok) return jsonResponse({ error: cleanEmail.error }, 400, corsHeaders);

  const spamCheck = detectContactSpam(cleanMessage.value, cleanSender.value);
  if (spamCheck.isSpam) {
    return jsonResponse({ error: spamCheck.reason, spamBlocked: true }, 400, corsHeaders);
  }

  const attCheck = decodeTicketAttachments(payload.attachments);
  if (!attCheck.ok) {
    return jsonResponse({ error: attCheck.error }, attCheck.status, corsHeaders);
  }

  let pagePath = "";
  if (typeof payload.pagePath === "string") {
    const rawPath = payload.pagePath.trim().slice(0, 200);
    if (rawPath.startsWith("/") && !rawPath.startsWith("//") && !/[\r\n<>"]/.test(rawPath)) {
      pagePath = rawPath;
    }
  }

  const rlKey = guest ? `${guest.guestHash}:${ip}` : ip;
  if (checkDuplicateContactMessage(`new:${rlKey}`, cleanMessage.value)) {
    return jsonResponse({ error: "A similar message was already sent recently. Please wait before resending." }, 429, corsHeaders);
  }
  const rlHour = checkRateLimit("contact_msg_hour", rlKey, 3, 60 * 60_000);
  if (!rlHour.allowed) {
    return jsonResponse({ error: "You have opened several tickets recently. Please wait an hour or reply in an existing ticket." }, 429, corsHeaders);
  }
  const rlDay = checkRateLimit("contact_msg_day", rlKey, 6, 24 * 60 * 60_000);
  if (!rlDay.allowed) {
    return jsonResponse({ error: "Daily new-ticket limit reached (6 per day)." }, 429, corsHeaders);
  }
  if (attCheck.decoded.length > 0) {
    const rlFiles = checkRateLimit("contact_files_day", rlKey, 6, 24 * 60 * 60_000);
    if (!rlFiles.allowed) {
      return jsonResponse({ error: "Daily attachment limit reached (6 file uploads per day). You can still send text messages." }, 429, corsHeaders);
    }
  }

  const senderLabel = cleanSender.value || (guest ? guest.nickname : "Anonymous");
  const id = `tk_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const accessToken = `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const tokenHash = await hashTicketAccessToken(id, accessToken);
  const nowIso = new Date().toISOString();

  try {
    if (attCheck.totalBytes > 0) {
      const capRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM maintainer_ticket_files WHERE chunk_index = 0"
      ).first();
      if (Number(capRow?.total_bytes || 0) + attCheck.totalBytes > CONTACT_GLOBAL_FILES_CAP_BYTES) {
        return jsonResponse({ error: "Attachment storage is temporarily full. Send your message as text without files." }, 503, corsHeaders);
      }
    }

    await env.DB.prepare(
      `INSERT INTO maintainer_messages
       (id, token_hash, category, sender_label, contact_hint, page_path, message, guest_hash, status, reply_count, last_sender, last_message_at, reviewed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread', 0, 'user', ?, NULL, ?, ?)`
    ).bind(
      id,
      tokenHash,
      category,
      senderLabel,
      cleanEmail.value,
      pagePath,
      cleanMessage.value,
      guest ? guest.guestHash : "",
      nowIso,
      nowIso,
      nowIso
    ).run();

    const savedAttachments = await storeTicketAttachments(env, id, "", attCheck.decoded, nowIso);
    await trackDailyWrite(env, 1 + savedAttachments.length);

    return jsonResponse({
      success: true,
      ticket: {
        id,
        accessToken,
        category,
        senderLabel,
        status: "unread",
        replyCount: 0,
        lastSender: "user",
        lastMessageAt: nowIso,
        createdAt: nowIso,
        messages: [
          {
            id,
            senderRole: "user",
            senderLabel,
            body: cleanMessage.value,
            attachments: savedAttachments,
            createdAt: nowIso
          }
        ]
      }
    }, 201, { ...corsHeaders, "Cache-Control": "no-store" });
  } catch (_) {
    return jsonResponse({ error: "Failed to create ticket. Please try again later." }, 503, corsHeaders);
  }
}

async function handleGetContactTicket(request, env, ticketId) {
  const corsHeaders = { ...getCommunityCorsHeaders(env), "Cache-Control": "no-store" };
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Messaging database is not configured" }, 503, corsHeaders);

  const rawToken = request.headers.get("X-AMAES-Ticket-Token") || "";
  try {
    const row = await verifyTicketAccess(env, ticketId, rawToken);
    if (!row || row.status === "deleted") {
      return jsonResponse({ error: "Ticket not found or invalid key" }, 404, corsHeaders);
    }
    const repRes = await env.DB.prepare(
      `SELECT id, sender_role, sender_label, body, created_at
       FROM maintainer_ticket_replies
       WHERE ticket_id = ?
       ORDER BY created_at ASC
       LIMIT 40`
    ).bind(ticketId).all();

    const filesByOwner = new Map();
    try {
      const fRes = await env.DB.prepare(
        `SELECT id, reply_id, file_name, mime_type, size_bytes, created_at
         FROM maintainer_ticket_files
         WHERE ticket_id = ? AND chunk_index = 0
         ORDER BY created_at ASC`
      ).bind(ticketId).all();
      for (const f of fRes?.results || []) {
        const ownerKey = f.reply_id || row.id;
        if (!filesByOwner.has(ownerKey)) filesByOwner.set(ownerKey, []);
        filesByOwner.get(ownerKey).push({
          fileId: f.id,
          fileName: f.file_name,
          mimeType: f.mime_type,
          sizeBytes: Number(f.size_bytes || 0)
        });
      }
    } catch (_) {}

    const messages = [
      {
        id: row.id,
        senderRole: "user",
        senderLabel: row.sender_label || "You",
        body: row.message || "",
        attachments: filesByOwner.get(row.id) || [],
        createdAt: row.created_at
      },
      ...(repRes?.results || []).map((rep) => ({
        id: rep.id,
        senderRole: rep.sender_role === "maintainer" ? "maintainer" : "user",
        senderLabel: rep.sender_label || (rep.sender_role === "maintainer" ? "AMAES Maintainer" : "You"),
        body: rep.body || "",
        attachments: filesByOwner.get(rep.id) || [],
        createdAt: rep.created_at
      }))
    ];

    return jsonResponse({
      ticket: {
        id: row.id,
        category: row.category || "general",
        senderLabel: row.sender_label || "Anonymous",
        status: row.status,
        replyCount: Number(row.reply_count || (messages.length - 1)),
        lastSender: row.last_sender || "user",
        lastMessageAt: row.last_message_at || row.created_at,
        createdAt: row.created_at,
        messages
      }
    }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to load ticket" }, 503, corsHeaders);
  }
}

async function handleReplyContactTicket(request, env, ticketId) {
  const corsHeaders = { ...getCommunityCorsHeaders(env), "Cache-Control": "no-store" };
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Messaging database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;

  const ua = (request.headers.get("User-Agent") || "").trim();
  if (!ua || PORTAL_BOT_UA_RE.test(ua)) {
    return jsonResponse({ error: "Automated traffic is excluded" }, 403, corsHeaders);
  }

  const rawToken = request.headers.get("X-AMAES-Ticket-Token") || "";
  const parsed = await readBoundedJson(request, 2_300_000);
  if (parsed.tooLarge) return jsonResponse({ error: "Reply with attachments is too large (max 1.5 MB total files)." }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const attCheck = decodeTicketAttachments(parsed.payload.attachments);
  if (!attCheck.ok) {
    return jsonResponse({ error: attCheck.error }, attCheck.status, corsHeaders);
  }
  const hasAtt = attCheck.decoded.length > 0;
  const cleanBody = sanitizeContactField(parsed.payload.message, { minLen: hasAtt ? 0 : 2, maxLen: 1500, fieldName: "Reply", allowEmpty: hasAtt });
  if (!cleanBody.ok) return jsonResponse({ error: cleanBody.error }, 400, corsHeaders);

  if (cleanBody.value) {
    const replySpam = detectContactSpam(cleanBody.value);
    if (replySpam.isSpam) {
      return jsonResponse({ error: replySpam.reason, spamBlocked: true }, 400, corsHeaders);
    }
  }

  const ip = getRateLimitKey(request, "anon");
  if (cleanBody.value && !hasAtt && checkDuplicateContactMessage(`reply:${ticketId}:${ip}`, cleanBody.value)) {
    return jsonResponse({ error: "You already sent that exact reply recently." }, 429, corsHeaders);
  }
  const rlHour = checkRateLimit("contact_reply_hour", `${ticketId}:${ip}`, 8, 60 * 60_000);
  if (!rlHour.allowed) {
    return jsonResponse({ error: "Too many replies sent quickly. Please wait a bit before replying again." }, 429, corsHeaders);
  }
  const rlDay = checkRateLimit("contact_reply_day", `${ticketId}:${ip}`, 20, 24 * 60 * 60_000);
  if (!rlDay.allowed) {
    return jsonResponse({ error: "Daily reply limit reached for this ticket." }, 429, corsHeaders);
  }
  if (hasAtt) {
    const rlFiles = checkRateLimit("contact_files_day", ip, 6, 24 * 60 * 60_000);
    if (!rlFiles.allowed) {
      return jsonResponse({ error: "Daily attachment limit reached (6 file uploads per day). You can still send text replies." }, 429, corsHeaders);
    }
  }

  try {
    const row = await verifyTicketAccess(env, ticketId, rawToken);
    if (!row || row.status === "deleted") {
      return jsonResponse({ error: "Ticket not found or invalid key" }, 404, corsHeaders);
    }
    if (row.status === "archived") {
      return jsonResponse({ error: "This ticket has been closed. Start a new ticket if you still need help." }, 409, corsHeaders);
    }
    if (Number(row.reply_count || 0) >= CONTACT_MAX_REPLIES_PER_TICKET) {
      return jsonResponse({ error: `Ticket reply limit reached (${CONTACT_MAX_REPLIES_PER_TICKET}). Start a new ticket to continue.` }, 400, corsHeaders);
    }
    if (attCheck.totalBytes > 0) {
      const tkFileRow = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM maintainer_ticket_files WHERE ticket_id = ? AND chunk_index = 0"
      ).bind(ticketId).first();
      if (Number(tkFileRow?.cnt || 0) + attCheck.decoded.length > CONTACT_MAX_FILES_PER_TICKET) {
        return jsonResponse({ error: `Maximum ${CONTACT_MAX_FILES_PER_TICKET} files per ticket reached. Send text or open a new ticket.` }, 400, corsHeaders);
      }
      const capRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM maintainer_ticket_files WHERE chunk_index = 0"
      ).first();
      if (Number(capRow?.total_bytes || 0) + attCheck.totalBytes > CONTACT_GLOBAL_FILES_CAP_BYTES) {
        return jsonResponse({ error: "Attachment storage is temporarily full. Send your reply as text without files." }, 503, corsHeaders);
      }
    }

    const replyId = `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const nowIso = new Date().toISOString();
    const senderLabel = row.sender_label || "Anonymous";
    const bodyText = cleanBody.value || "[Attachment]";

    await env.DB.prepare(
      `INSERT INTO maintainer_ticket_replies (id, ticket_id, sender_role, sender_label, body, created_at)
       VALUES (?, ?, 'user', ?, ?, ?)`
    ).bind(replyId, ticketId, senderLabel, bodyText, nowIso).run();

    const savedAttachments = await storeTicketAttachments(env, ticketId, replyId, attCheck.decoded, nowIso);

    await env.DB.prepare(
      `UPDATE maintainer_messages
       SET status = 'unread', reviewed_at = NULL, reply_count = reply_count + 1,
           last_sender = 'user', last_message_at = ?, updated_at = ?
       WHERE id = ?`
    ).bind(nowIso, nowIso, ticketId).run();

    await trackDailyWrite(env, 2 + savedAttachments.length);

    return jsonResponse({
      success: true,
      status: "unread",
      reply: {
        id: replyId,
        senderRole: "user",
        senderLabel,
        body: bodyText,
        attachments: savedAttachments,
        createdAt: nowIso
      }
    }, 201, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to send reply" }, 503, corsHeaders);
  }
}

async function handleGetContactTicketFile(request, env, ticketId, fileId) {
  const corsHeaders = { ...getCommunityCorsHeaders(env), "Cache-Control": "no-store" };
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Messaging database is not configured" }, 503, corsHeaders);
  const rawToken = request.headers.get("X-AMAES-Ticket-Token") || "";
  try {
    const row = await verifyTicketAccess(env, ticketId, rawToken);
    if (!row || row.status === "deleted") {
      return jsonResponse({ error: "Ticket not found or invalid key" }, 404, corsHeaders);
    }
    const payload = await loadTicketFilePayload(env, ticketId, fileId);
    if (!payload) return jsonResponse({ error: "Attachment not found or already purged" }, 404, corsHeaders);
    return jsonResponse(payload, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to load attachment" }, 503, corsHeaders);
  }
}

async function handleAdminGetTicketFile(request, env, adminCorsHeaders, ticketId, fileId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const payload = await loadTicketFilePayload(env, ticketId, fileId);
    if (!payload) return jsonResponse({ error: "Attachment not found or already purged" }, 404, adminCorsHeaders);
    return jsonResponse(payload, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to load attachment" }, 503, adminCorsHeaders);
  }
}

async function handleAdminReplyContactTicket(request, env, adminCorsHeaders, ticketId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);

  const parsed = await readBoundedJson(request, 8192);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const cleanBody = sanitizeContactField(parsed.payload.body, { minLen: 1, maxLen: 2000, fieldName: "Reply" });
  if (!cleanBody.ok) return jsonResponse({ error: cleanBody.error }, 400, adminCorsHeaders);
  const closeTicket = Boolean(parsed.payload.closeTicket);

  try {
    const existing = await env.DB.prepare(
      "SELECT id, status FROM maintainer_messages WHERE id = ?"
    ).bind(ticketId).first();
    if (!existing || existing.status === "deleted") {
      return jsonResponse({ error: "Ticket not found" }, 404, adminCorsHeaders);
    }

    const replyId = `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const nowIso = new Date().toISOString();
    const nextStatus = closeTicket ? "archived" : "replied";

    await env.DB.prepare(
      `INSERT INTO maintainer_ticket_replies (id, ticket_id, sender_role, sender_label, body, created_at)
       VALUES (?, ?, 'maintainer', 'AMAES Maintainer', ?, ?)`
    ).bind(replyId, ticketId, cleanBody.value, nowIso).run();

    await env.DB.prepare(
      `UPDATE maintainer_messages
       SET status = ?, reviewed_at = ?, reply_count = reply_count + 1,
           last_sender = 'maintainer', last_message_at = ?, updated_at = ?
       WHERE id = ?`
    ).bind(nextStatus, nowIso, nowIso, nowIso, ticketId).run();

    return jsonResponse({
      success: true,
      ticketId,
      status: nextStatus,
      reply: {
        id: replyId,
        senderRole: "maintainer",
        senderLabel: "AMAES Maintainer",
        body: cleanBody.value,
        createdAt: nowIso
      }
    }, 201, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to save maintainer reply" }, 503, adminCorsHeaders);
  }
}

async function handleCreatePortalSubmission(request, env) {
  const corsHeaders = getCommunityCorsHeaders(env);
  if (request.headers.get("Origin") !== getAllowedPortalOrigin(env)) {
    return jsonResponse({ error: "Forbidden origin" }, 403, corsHeaders);
  }
  if (!env.DB) return jsonResponse({ error: "Submissions database is not configured" }, 503, corsHeaders);
  const pauseBlocked = await requireCommunityWritable(env, corsHeaders);
  if (pauseBlocked) return pauseBlocked;

  const guest = await verifyGuestSessionHeader(request, env);
  if (!guest) {
    return jsonResponse({ error: "Guest verification required", requiresVerification: true }, 401, corsHeaders);
  }

  // Max body ~2.8 MiB JSON (1.8 MiB base64 binary attachments + JSON metadata/text)
  const parsed = await readBoundedJson(request, 2_900_000);
  if (parsed.tooLarge) return jsonResponse({ error: "Submission is too large (max 1.8 MB total attachments)." }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  if (typeof payload.website === "string" && payload.website.trim() !== "") {
    return jsonResponse({ error: "Invalid submission" }, 400, corsHeaders);
  }
  if (payload.formOpenedAt !== undefined && payload.formOpenedAt !== null) {
    const openedMs = Number(payload.formOpenedAt);
    if (Number.isFinite(openedMs) && openedMs > 0 && (Date.now() - openedMs) < 1800) {
      return jsonResponse({ error: "Please take a moment before submitting your message." }, 400, corsHeaders);
    }
  }

  const subjectCode = String(payload.subjectCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!/^[A-Z]{2,8}\d{3,5}[A-Z]?$/.test(subjectCode)) {
    return jsonResponse({ error: "Enter a valid subject code (e.g. IT6205A, SHS1105)" }, 400, corsHeaders);
  }
  const cleanTitle = sanitizeCommunityText(payload.subjectTitle, { minLen: 3, maxLen: 120, fieldName: "Subject name" });
  if (!cleanTitle.ok) return jsonResponse({ error: cleanTitle.error }, 400, corsHeaders);
  const cleanNotes = sanitizeCommunityText(payload.notes, { minLen: 0, maxLen: 400, fieldName: "Note", allowEmpty: true });
  if (!cleanNotes.ok) return jsonResponse({ error: cleanNotes.error }, 400, corsHeaders);

  const level = SUBMISSION_ALLOWED_LEVELS.has(String(payload.level || "").trim())
    ? String(payload.level).trim()
    : "college";
  const parsedQa = sanitizeSubmissionQaList(payload.parsedQa);

  let rawText = "";
  if (typeof payload.rawText === "string" && payload.rawText.trim()) {
    rawText = payload.rawText
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
      .replace(/\r\n/g, "\n")
      .trim()
      .slice(0, 50_000);
    if (RELAY_XSS_RE.test(rawText) || COMMUNITY_BANNED_BRAND_RE.test(rawText)) {
      return jsonResponse({ error: "Submitted text contains disallowed scripts or third-party references." }, 400, corsHeaders);
    }
  }

  const rawAttachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  if (rawAttachments.length > SUBMISSION_MAX_ATTACHMENTS) {
    return jsonResponse({ error: `Maximum ${SUBMISSION_MAX_ATTACHMENTS} file attachments per submission.` }, 400, corsHeaders);
  }

  const decodedAttachments = [];
  let totalAttachmentBytes = 0;
  for (const att of rawAttachments) {
    if (!att || typeof att !== "object" || Array.isArray(att)) {
      return jsonResponse({ error: "Invalid attachment entry" }, 400, corsHeaders);
    }
    const mimeType = String(att.mimeType || "").trim().toLowerCase();
    if (!SUBMISSION_ALLOWED_MIMES.has(mimeType)) {
      return jsonResponse({ error: "Only WebP, PNG, JPEG images and PDF files are accepted as binary uploads." }, 400, corsHeaders);
    }
    const fileName = String(att.fileName || "attachment")
      .replace(/[^a-zA-Z0-9._ -]/g, "_")
      .trim()
      .slice(0, 120) || "attachment";
    const bytes = decodeBase64Strict(att.dataBase64);
    if (!bytes || bytes.length === 0) {
      return jsonResponse({ error: `Attachment "${fileName}" is empty or invalid base64.` }, 400, corsHeaders);
    }
    if (bytes.length > SUBMISSION_MAX_FILE_BYTES) {
      return jsonResponse({ error: `Attachment "${fileName}" exceeds the 1.5 MB per-file limit.` }, 413, corsHeaders);
    }
    if (!verifyAttachmentMagicBytes(bytes, mimeType)) {
      return jsonResponse({ error: `Attachment "${fileName}" does not match its declared file type.` }, 400, corsHeaders);
    }
    totalAttachmentBytes += bytes.length;
    if (totalAttachmentBytes > SUBMISSION_MAX_TOTAL_FILE_BYTES) {
      return jsonResponse({ error: "Total attachments exceed the 1.8 MB per-submission limit." }, 413, corsHeaders);
    }
    decodedAttachments.push({ fileName, mimeType, bytes });
  }

  if (parsedQa.length === 0 && rawText.length < 20 && decodedAttachments.length === 0) {
    return jsonResponse({ error: "Upload a Moodle review HTML/PDF/image/DOCX or paste at least 20 characters of Q&A text." }, 400, corsHeaders);
  }

  const ip = getRateLimitKey(request, "anon");
  const rlAll = checkRateLimit("portal_submission_day", `${guest.guestHash}:${ip}`, 5, 24 * 60 * 60_000);
  if (!rlAll.allowed) {
    return jsonResponse({ error: "Daily submission limit reached (5 per day)." }, 429, corsHeaders);
  }
  if (decodedAttachments.length > 0) {
    const rlFiles = checkRateLimit("portal_submission_files_day", `${guest.guestHash}:${ip}`, 3, 24 * 60 * 60_000);
    if (!rlFiles.allowed) {
      return jsonResponse({ error: "Daily file attachment limit reached (3 per day). You can still submit parsed HTML or text." }, 429, corsHeaders);
    }
  }

  try {
    if (totalAttachmentBytes > 0) {
      const inboxRow = await env.DB.prepare(
        "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM portal_submission_files WHERE chunk_index = 0"
      ).first();
      const currentInboxBytes = Number(inboxRow?.total_bytes || 0);
      if (currentInboxBytes + totalAttachmentBytes > SUBMISSION_GLOBAL_INBOX_CAP_BYTES) {
        return jsonResponse({
          error: "File upload inbox is temporarily full while pending files are being reviewed. You can still submit parsed Moodle HTML or pasted text."
        }, 503, corsHeaders);
      }
    }

    const format = SUBMISSION_ALLOWED_FORMATS.has(String(payload.format || "").trim())
      ? String(payload.format).trim()
      : (decodedAttachments.length > 0 && (parsedQa.length > 0 || rawText) ? "mixed"
        : decodedAttachments.length > 0 ? "file_upload"
        : parsedQa.length > 0 ? "moodle_html_parsed"
        : "text_paste");

    const id = `s_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const nowIso = new Date().toISOString();
    const lockedNick = await findLockedGuestNickname(env, guest.guestHash);
    const effectiveNickname = lockedNick || guest.nickname;

    await env.DB.prepare(
      `INSERT INTO portal_answer_submissions
       (id, subject_code, subject_title, level, format, parsed_qa_json, raw_text, notes, question_count, attachment_count, attachment_bytes, guest_hash, guest_nickname, status, review_note, created_at, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, NULL)`
    ).bind(
      id,
      subjectCode,
      cleanTitle.value,
      level,
      format,
      JSON.stringify(parsedQa),
      rawText,
      cleanNotes.value,
      parsedQa.length,
      decodedAttachments.length,
      totalAttachmentBytes,
      guest.guestHash,
      effectiveNickname,
      nowIso
    ).run();

    for (const att of decodedAttachments) {
      const fileId = `f_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
      const totalChunks = Math.max(1, Math.ceil(att.bytes.length / SUBMISSION_CHUNK_BINARY_BYTES));
      for (let c = 0; c < totalChunks; c += 1) {
        const start = c * SUBMISSION_CHUNK_BINARY_BYTES;
        const end = Math.min(att.bytes.length, start + SUBMISSION_CHUNK_BINARY_BYTES);
        const chunkB64 = encodeBase64Bytes(att.bytes.subarray(start, end));
        await env.DB.prepare(
          `INSERT INTO portal_submission_files
           (id, submission_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          fileId,
          id,
          att.fileName,
          att.mimeType,
          att.bytes.length,
          c,
          totalChunks,
          chunkB64,
          nowIso
        ).run();
      }
    }

    const lockedSessionToken = await signGuestSession(env, {
      gh: guest.guestHash,
      nick: effectiveNickname,
      exp: guest.exp,
      lk: true
    });
    await trackDailyWrite(env, 1 + decodedAttachments.length);

    return jsonResponse({
      success: true,
      guestSession: {
        sessionToken: lockedSessionToken,
        nickname: effectiveNickname,
        locked: true,
        expiresAt: new Date(guest.exp).toISOString()
      },
      submission: {
        id,
        subjectCode,
        subjectTitle: cleanTitle.value,
        level,
        format,
        questionCount: parsedQa.length,
        attachmentCount: decodedAttachments.length,
        attachmentBytes: totalAttachmentBytes,
        status: "pending",
        createdAt: nowIso
      }
    }, 201, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to save submission" }, 503, corsHeaders);
  }
}

async function handleAdminListSubmissions(request, env, adminCorsHeaders) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const url = new URL(request.url);
  const rawStatus = String(url.searchParams.get("status") || "pending").trim().toLowerCase();
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
  const allowedFilter = rawStatus === "all" || rawStatus === "pending" || rawStatus === "approved" || rawStatus === "rejected" || rawStatus === "merged"
    ? rawStatus
    : "pending";
  try {
    const stmt = allowedFilter === "all"
      ? env.DB.prepare(
          `SELECT id, subject_code, subject_title, level, format, notes, question_count, attachment_count, attachment_bytes, guest_nickname, status, review_note, created_at, reviewed_at
           FROM portal_answer_submissions
           ORDER BY created_at DESC
           LIMIT ?`
        ).bind(limit)
      : env.DB.prepare(
          `SELECT id, subject_code, subject_title, level, format, notes, question_count, attachment_count, attachment_bytes, guest_nickname, status, review_note, created_at, reviewed_at
           FROM portal_answer_submissions
           WHERE status = ?
           ORDER BY created_at DESC
           LIMIT ?`
        ).bind(allowedFilter, limit);
    const res = await stmt.all();
    const inboxRow = await env.DB.prepare(
      "SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM portal_submission_files WHERE chunk_index = 0"
    ).first();
    return jsonResponse({
      statusFilter: allowedFilter,
      pendingInboxBytes: Number(inboxRow?.total_bytes || 0),
      inboxCapBytes: SUBMISSION_GLOBAL_INBOX_CAP_BYTES,
      submissions: res?.results || []
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to list submissions" }, 503, adminCorsHeaders);
  }
}

async function handleAdminInspectSubmission(request, env, adminCorsHeaders, submissionId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const row = await env.DB.prepare(
      `SELECT id, subject_code, subject_title, level, format, parsed_qa_json, raw_text, notes, question_count, attachment_count, attachment_bytes, guest_nickname, status, review_note, created_at, reviewed_at
       FROM portal_answer_submissions
       WHERE id = ?`
    ).bind(submissionId).first();
    if (!row) return jsonResponse({ error: "Submission not found" }, 404, adminCorsHeaders);

    const filesRes = await env.DB.prepare(
      `SELECT id, file_name, mime_type, size_bytes, total_chunks, created_at
       FROM portal_submission_files
       WHERE submission_id = ? AND chunk_index = 0
       ORDER BY created_at ASC`
    ).bind(submissionId).all();

    let parsedQa = [];
    try {
      const parsed = JSON.parse(row.parsed_qa_json || "[]");
      if (Array.isArray(parsed)) parsedQa = parsed;
    } catch (_) {}

    return jsonResponse({
      submission: {
        id: row.id,
        subjectCode: row.subject_code,
        subjectTitle: row.subject_title,
        level: row.level,
        format: row.format,
        notes: row.notes,
        questionCount: Number(row.question_count || 0),
        attachmentCount: Number(row.attachment_count || 0),
        attachmentBytes: Number(row.attachment_bytes || 0),
        guestNickname: row.guest_nickname,
        status: row.status,
        reviewNote: row.review_note || "",
        createdAt: row.created_at,
        reviewedAt: row.reviewed_at || null,
        parsedQa,
        rawText: row.raw_text || "",
        attachments: (filesRes?.results || []).map((f) => ({
          fileId: f.id,
          fileName: f.file_name,
          mimeType: f.mime_type,
          sizeBytes: Number(f.size_bytes || 0)
        }))
      }
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to inspect submission" }, 503, adminCorsHeaders);
  }
}

async function handleAdminDownloadSubmissionFile(request, env, adminCorsHeaders, submissionId, fileId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  try {
    const chunksRes = await env.DB.prepare(
      `SELECT id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64
       FROM portal_submission_files
       WHERE submission_id = ? AND id = ?
       ORDER BY chunk_index ASC`
    ).bind(submissionId, fileId).all();
    const chunks = Array.isArray(chunksRes?.results) ? chunksRes.results : [];
    if (chunks.length === 0) {
      return jsonResponse({ error: "Attachment not found or already purged" }, 404, adminCorsHeaders);
    }

    const decodedParts = [];
    let totalLen = 0;
    for (const ch of chunks) {
      const part = decodeBase64Strict(ch.data_base64);
      if (!part) return jsonResponse({ error: "Corrupt attachment chunk" }, 500, adminCorsHeaders);
      decodedParts.push(part);
      totalLen += part.length;
    }
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of decodedParts) {
      merged.set(part, offset);
      offset += part.length;
    }

    return jsonResponse({
      fileId: chunks[0].id,
      submissionId,
      fileName: chunks[0].file_name,
      mimeType: chunks[0].mime_type,
      sizeBytes: totalLen,
      dataBase64: encodeBase64Bytes(merged)
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to download attachment" }, 503, adminCorsHeaders);
  }
}

async function handleAdminUpdateSubmissionStatus(request, env, adminCorsHeaders, submissionId) {
  const auth = authorizeCommunityModRequest(request, env, adminCorsHeaders);
  if (!auth.ok) return auth.response;
  if (!env.DB) return jsonResponse({ error: "Database is not configured" }, 503, adminCorsHeaders);
  const parsed = await readBoundedJson(request, 4096);
  if (parsed.tooLarge || parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object") {
    return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
  }
  const nextStatus = String(parsed.payload.status || "").trim().toLowerCase();
  if (!["pending", "approved", "rejected", "merged"].includes(nextStatus)) {
    return jsonResponse({ error: "status must be pending, approved, rejected, or merged" }, 400, adminCorsHeaders);
  }
  const reviewNote = typeof parsed.payload.reviewNote === "string"
    ? parsed.payload.reviewNote.trim().slice(0, 300)
    : "";
  const shouldPurgeFiles = Boolean(parsed.payload.purgeFiles) || nextStatus === "merged" || nextStatus === "rejected";
  const nowIso = new Date().toISOString();

  try {
    let purgedFiles = 0;
    if (shouldPurgeFiles) {
      const delRes = await env.DB.prepare(
        "DELETE FROM portal_submission_files WHERE submission_id = ?"
      ).bind(submissionId).run();
      purgedFiles = Number(delRes?.meta?.changes || 0);
    }

    const res = shouldPurgeFiles
      ? await env.DB.prepare(
          `UPDATE portal_answer_submissions
           SET status = ?, review_note = ?, reviewed_at = ?, attachment_bytes = 0
           WHERE id = ?`
        ).bind(nextStatus, reviewNote, nowIso, submissionId).run()
      : await env.DB.prepare(
          `UPDATE portal_answer_submissions
           SET status = ?, review_note = ?, reviewed_at = ?
           WHERE id = ?`
        ).bind(nextStatus, reviewNote, nowIso, submissionId).run();

    if (Number(res?.meta?.changes || 0) === 0) {
      return jsonResponse({ error: "Submission not found" }, 404, adminCorsHeaders);
    }
    return jsonResponse({
      success: true,
      id: submissionId,
      status: nextStatus,
      purgedFileChunks: purgedFiles,
      reviewedAt: nowIso
    }, 200, adminCorsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to update submission status" }, 503, adminCorsHeaders);
  }
}

const COURSE_REVIEWABILITY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const COURSE_REVIEWABILITY_MIN_REPORTS = 3;
const ANSWER_SHARING_DISABLED_COURSES = new Set();

async function getCourseReviewabilityReportSummary(env, subjectCode) {
  if (!env.DB) throw new Error("Course reviewability database is not configured");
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

  const parsed = await readBoundedJson(request, 1_024);
  if (parsed.tooLarge) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;

  const subjectCode = String(payload.subjectCode || "").trim().toUpperCase();
  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!/^[A-Z0-9_-]{2,16}$/.test(subjectCode) ||
      payload.reviewPermitted !== false ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(installationId)) {
    return jsonResponse({ error: "A course code, explicit restricted-review result, and anonymous installation ID are required" }, 400, corsHeaders);
  }

  try {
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

function normalizeCourseCode(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

async function fetchRepoCourseExists(rawBase, relativePath, subjectCode) {
  const courseResponse = await fetch(`${rawBase.replace(/\/+$/, "")}/${relativePath}`);
  if (!courseResponse.ok) return false;
  const course = await courseResponse.json().catch(() => null);
  return Boolean(course && typeof course === "object" && String(course.subjectCode || "").trim().toUpperCase() === subjectCode);
}

function extractAmauoedCatalogCodes(html, catalogUrl = "https://amauoed.com/courses") {
  const codes = new Set();
  if (typeof html !== "string" || !html) return codes;
  let catalogHost = "amauoed.com";
  try {
    catalogHost = new URL(catalogUrl).hostname.toLowerCase();
  } catch (_) {}

  const anchorRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRe.exec(html)) !== null) {
    const rawHref = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!rawHref || !rawHref.includes("/courses/")) continue;

    let parsedHref;
    try {
      parsedHref = new URL(rawHref, catalogUrl);
    } catch (_) {
      continue;
    }
    const host = parsedHref.hostname.toLowerCase();
    if (host !== catalogHost && host !== "amauoed.com" && host !== "www.amauoed.com") {
      continue;
    }
    if (!parsedHref.pathname.includes("/courses/")) continue;

    const innerText = (match[4] || "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\s+/g, " ")
      .trim();

    const textForwardRe = /\b([A-Za-z]{2,10})[- ]?(\d{3,4}[A-Za-z]?)\b/g;
    let textMatch;
    while ((textMatch = textForwardRe.exec(innerText)) !== null) {
      codes.add(normalizeCourseCode(`${textMatch[1]}${textMatch[2]}`));
    }

    const slug = parsedHref.pathname.replace(/\/+$/, "").split("/").pop() || "";
    const trailingReversed = slug.match(/(?:^|[-_])(\d{3,4}[A-Za-z]?)-([A-Za-z]{2,10})$/);
    if (trailingReversed) {
      codes.add(normalizeCourseCode(`${trailingReversed[2]}${trailingReversed[1]}`));
    } else {
      const slugReversedRe = /(?:^|[^A-Za-z0-9])(\d{3,4}[A-Za-z]?)[- _]([A-Za-z]{2,10})(?=$|[^A-Za-z0-9])/g;
      let revMatch;
      while ((revMatch = slugReversedRe.exec(slug)) !== null) {
        codes.add(normalizeCourseCode(`${revMatch[2]}${revMatch[1]}`));
      }
      const slugForwardRe = /(?:^|[^A-Za-z0-9])([A-Za-z]{2,10})[- _]?(\d{3,4}[A-Za-z]?)(?=$|[^A-Za-z0-9])/g;
      let fwdMatch;
      while ((fwdMatch = slugForwardRe.exec(slug)) !== null) {
        codes.add(normalizeCourseCode(`${fwdMatch[1]}${fwdMatch[2]}`));
      }
    }
  }
  return codes;
}

async function handleStudyGuideRefreshRequest(request, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: "Study-guide refresh queue is not configured" }, 503, corsHeaders);
  }
  const parsed = await readBoundedJson(request, 1_024);
  if (parsed.tooLarge) return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const payload = parsed.payload;
  const subjectCode = String(payload.subjectCode || "").trim().toUpperCase();
  const installationId = request.headers.get("X-AMAES-Installation") || "";
  if (!/^[A-Z0-9_-]{2,16}$/.test(subjectCode) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(installationId)) {
    return jsonResponse({ error: "Valid course code and anonymous installation ID are required" }, 400, corsHeaders);
  }

  try {
    const rawBase = env.PUBLIC_DATABASE_RAW_URL || "";
    if (rawBase) {
      let validated = await fetchRepoCourseExists(rawBase, `data/${subjectCode}.json`, subjectCode);
      if (!validated) {
        validated = await fetchRepoCourseExists(rawBase, `data/study-guides/${subjectCode}.json`, subjectCode);
      }
      if (!validated) {
        validated = await fetchRepoCourseExists(rawBase, `data/amauoed/${subjectCode}.json`, subjectCode);
      }
      if (!validated) {
        const catalogUrl = env.STUDY_GUIDE_CATALOG_URL || env.AMAUOED_CATALOG_URL || "https://amauoed.com/courses";
        let catalogResponse;
        try {
          catalogResponse = await fetch(catalogUrl, {
            headers: {
              "User-Agent": "AMAES-Community-Relay/1.0 (+https://study-tool-amaes.pages.dev/)",
              "Accept": "text/html,application/xhtml+xml"
            }
          });
        } catch (_) {
          return jsonResponse({ error: "Course catalog lookup failed" }, 503, corsHeaders);
        }
        if (!catalogResponse || !catalogResponse.ok) {
          return jsonResponse({ error: "Course catalog lookup failed" }, 503, corsHeaders);
        }
        let catalogHtml = "";
        try {
          catalogHtml = await catalogResponse.text();
        } catch (_) {
          return jsonResponse({ error: "Course catalog lookup failed" }, 503, corsHeaders);
        }
        const catalogCodes = extractAmauoedCatalogCodes(catalogHtml, catalogUrl);
        if (!catalogCodes.has(normalizeCourseCode(subjectCode))) {
          return jsonResponse({ error: "Unknown course code" }, 404, corsHeaders);
        }
      }
    }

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

const DEFAULT_USERSCRIPT_NOTICE = {
  enabled: true,
  standaloneTitle: "AMAES Toolkit userscript is discontinued",
  standaloneBody: "Install the official MV3 browser extension for continued updates, verified answers, and AI assistance.",
  standaloneCtaLabel: "Get Official Extension",
  standaloneCtaUrl: "https://study-tool-amaes.pages.dev/install",
  extensionActiveMode: "compact",
  extensionActiveTitle: "Official MV3 Extension Active",
  extensionActiveBody: "You can safely remove this discontinued userscript from your script manager.",
  dismissible: true
};

async function handlePublicConfig(env, corsHeaders) {
  const cfgSig = JSON.stringify(Object.keys(env).filter((k) => typeof env[k] === "string").sort().map((k) => [k, env[k]]));
  const cfgKey = `public_config|${cfgSig}`;
  const cachedCfg = getIsolateReadCache(env, cfgKey, 120_000);
  if (cachedCfg) {
    return new Response(cachedCfg, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=120, s-maxage=300"
      }
    });
  }
  const links = getPublicLinks(env);
  const [flags, selectors, rules, themeVars, cssRules, userscriptNotice, announcement] = await Promise.all([
    resolveFeatureFlags(env),
    resolveRemoteConfigSection(env, "selectors", "MOODLE_SELECTORS_JSON"),
    resolveRemoteConfigSection(env, "rules", "REMOTE_RULES_JSON", { copyCardCollapseMinItems: 5 }),
    resolveRemoteConfigSection(env, "themeVars", "REMOTE_THEME_VARS_JSON"),
    resolveRemoteConfigSection(env, "cssRules", "REMOTE_CSS_RULES_JSON"),
    resolveRemoteConfigSection(env, "userscriptNotice", "USERSCRIPT_NOTICE_JSON", {
      ...DEFAULT_USERSCRIPT_NOTICE,
      standaloneCtaUrl: links.extension
    }),
    resolveRemoteAnnouncement(env)
  ]);

  const cfgBody = JSON.stringify({
    minVersion: env.MIN_CLIENT_VERSION || "0.1.0",
    latestVersion: getLatestVersion(env),
    links,
    flags,
    selectors,
    rules,
    themeVars,
    cssRules,
    userscriptNotice,
    announcement,
    updatedAt: new Date().toISOString()
  });
  setIsolateReadCache(env, cfgKey, cfgBody);
  return new Response(cfgBody, {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=120, s-maxage=300"
    }
  });
}

function verifyExportSecret(request, env) {
  const expectedSecret = String(env.EXPORT_SECRET || "");
  if (!expectedSecret) {
    return { ok: false, status: 503, error: "Export endpoint is not configured" };
  }
  const authHeader = request.headers.get("Authorization") || "";
  const headerSecret = request.headers.get("X-AMAES-Export-Secret") || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : headerSecret.trim();
  if (!provided || !timingSafeEqual(provided, expectedSecret)) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }
  return { ok: true };
}

async function handleDatabaseExport(request, env, corsHeaders) {
  const auth = verifyExportSecret(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  const url = new URL(request.url);
  const includeAll = url.searchParams.get("all") === "1";
  const markExported = url.searchParams.get("markExported") === "1";
  const rawAfterId = url.searchParams.get("afterId");
  let afterId = 0;
  if (rawAfterId !== null && rawAfterId !== "") {
    const parsedAfterId = Number(rawAfterId);
    if (!Number.isInteger(parsedAfterId) || parsedAfterId < 0) {
      return jsonResponse({ error: "Invalid afterId parameter" }, 400, corsHeaders);
    }
    afterId = parsedAfterId;
  }

  let stmt;
  if (afterId > 0) {
    const query = includeAll
      ? `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions WHERE id > ? ORDER BY id ASC LIMIT 2001`
      : `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions WHERE status = 'pending' AND id > ? ORDER BY id ASC LIMIT 2001`;
    stmt = env.DB.prepare(query).bind(afterId);
  } else {
    const query = includeAll
      ? `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions ORDER BY id ASC LIMIT 2001`
      : `SELECT id, subject_code, source, evidence_type, payload_json, created_at FROM community_submissions WHERE status = 'pending' ORDER BY id ASC LIMIT 2001`;
    stmt = env.DB.prepare(query);
  }

  const result = await stmt.all();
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
  const auth = verifyExportSecret(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 4_096);
  if (parsed.tooLarge) {
    return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }
  const body = parsed.payload;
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

function safeParseJsonObject(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

async function handleTriageExport(request, env, corsHeaders) {
  const auth = verifyExportSecret(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  const url = new URL(request.url);
  const kind = String(url.searchParams.get("kind") || "all").trim();
  const validKinds = new Set(["all", "bug_reports", "anomaly_reports", "unknown_signatures", "study_guide_refresh"]);
  if (!validKinds.has(kind)) {
    return jsonResponse({ error: "Invalid triage kind" }, 400, corsHeaders);
  }

  const rawLimit = url.searchParams.get("limit");
  let limit = 100;
  if (rawLimit !== null && rawLimit !== "") {
    const parsedLimit = Number(rawLimit);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 500) {
      return jsonResponse({ error: "Invalid limit parameter (must be integer 1..500)" }, 400, corsHeaders);
    }
    limit = parsedLimit;
  }

  let cursorBugId = 0;
  let cursorAnomalyId = 0;
  let cursorUnknownAt = "";
  let cursorRefreshAt = 0;

  try {
    const cursorRows = await env.DB.prepare(
      "SELECT kind, cursor_text, cursor_int FROM triage_cursors"
    ).all();
    for (const row of cursorRows?.results || []) {
      if (row.kind === "bug_reports" && Number.isInteger(Number(row.cursor_int))) {
        cursorBugId = Math.max(0, Number(row.cursor_int));
      } else if (row.kind === "anomaly_reports" && Number.isInteger(Number(row.cursor_int))) {
        cursorAnomalyId = Math.max(0, Number(row.cursor_int));
      } else if (row.kind === "unknown_signatures" && typeof row.cursor_text === "string") {
        cursorUnknownAt = row.cursor_text;
      } else if (row.kind === "study_guide_refresh" && Number.isInteger(Number(row.cursor_int))) {
        cursorRefreshAt = Math.max(0, Number(row.cursor_int));
      }
    }
  } catch (_) {
    // Fallback cleanly to empty cursors
  }

  let hasMore = false;
  let bugReports = [];
  let anomalyReports = [];
  let unknownSignatures = [];
  let studyGuideRefreshRequests = [];

  let maxBugId = cursorBugId;
  let maxAnomalyId = cursorAnomalyId;
  let latestUnknownAt = cursorUnknownAt;
  let latestRefreshAt = cursorRefreshAt;

  try {
    if (kind === "all" || kind === "bug_reports") {
      const res = await env.DB.prepare(
        "SELECT id, title, payload_json, created_at FROM bug_reports WHERE id > ? ORDER BY id ASC LIMIT ?"
      ).bind(cursorBugId, limit + 1).all();
      const all = Array.isArray(res?.results) ? res.results : [];
      if (all.length > limit) hasMore = true;
      const rows = all.slice(0, limit);
      bugReports = rows.map(row => {
        const idNum = Number(row.id || 0);
        if (idNum > maxBugId) maxBugId = idNum;
        return {
          id: row.id,
          title: row.title,
          payload: safeParseJsonObject(row.payload_json),
          createdAt: row.created_at
        };
      });
    }

    if (kind === "all" || kind === "anomaly_reports") {
      const res = await env.DB.prepare(
        "SELECT id, dedupe_key, anomaly_type, subject_code, payload_json, created_at FROM anomaly_reports WHERE id > ? ORDER BY id ASC LIMIT ?"
      ).bind(cursorAnomalyId, limit + 1).all();
      const all = Array.isArray(res?.results) ? res.results : [];
      if (all.length > limit) hasMore = true;
      const rows = all.slice(0, limit);
      anomalyReports = rows.map(row => {
        const idNum = Number(row.id || 0);
        if (idNum > maxAnomalyId) maxAnomalyId = idNum;
        return {
          id: row.id,
          dedupeKey: row.dedupe_key,
          anomalyType: row.anomaly_type,
          subjectCode: row.subject_code,
          payload: safeParseJsonObject(row.payload_json),
          createdAt: row.created_at
        };
      });
    }

    if (kind === "all" || kind === "unknown_signatures") {
      const res = await env.DB.prepare(
        "SELECT signature, subject_code, reported_at FROM reported_unknown_signatures WHERE COALESCE(reported_at, '') > ? ORDER BY reported_at ASC, signature ASC LIMIT ?"
      ).bind(cursorUnknownAt, limit + 1).all();
      const all = Array.isArray(res?.results) ? res.results : [];
      if (all.length > limit) hasMore = true;
      const rows = all.slice(0, limit);
      unknownSignatures = rows.map(row => {
        const repAt = String(row.reported_at || "");
        if (repAt > latestUnknownAt) latestUnknownAt = repAt;
        return {
          signature: row.signature,
          subjectCode: row.subject_code,
          reportedAt: row.reported_at
        };
      });
    }

    if (kind === "all" || kind === "study_guide_refresh") {
      const res = await env.DB.prepare(
        "SELECT subject_code, requested_at, issue_number FROM study_guide_refresh_requests WHERE requested_at > ? ORDER BY requested_at ASC LIMIT ?"
      ).bind(cursorRefreshAt, limit + 1).all();
      const all = Array.isArray(res?.results) ? res.results : [];
      if (all.length > limit) hasMore = true;
      const rows = all.slice(0, limit);
      studyGuideRefreshRequests = rows.map(row => {
        const reqAt = Number(row.requested_at || 0);
        if (reqAt > latestRefreshAt) latestRefreshAt = reqAt;
        return {
          subjectCode: row.subject_code,
          requestedAt: row.requested_at,
          issueNumber: row.issue_number ?? null
        };
      });
    }
  } catch (_) {
    return jsonResponse({ error: "Failed to query triage records" }, 500, corsHeaders);
  }

  return jsonResponse({
    exportedAt: new Date().toISOString(),
    bugReports,
    anomalyReports,
    unknownSignatures,
    studyGuideRefreshRequests,
    cursors: {
      maxBugId,
      maxAnomalyId,
      latestUnknownAt,
      latestRefreshAt
    },
    hasMore
  }, 200, corsHeaders);
}

async function handleTriageAck(request, env, corsHeaders) {
  const auth = verifyExportSecret(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status, corsHeaders);
  }
  if (!env.DB) {
    return jsonResponse({ error: "Database binding is not configured" }, 503, corsHeaders);
  }

  const parsed = await readBoundedJson(request, 4_096);
  if (parsed.tooLarge) {
    return jsonResponse({ error: "Request is too large" }, 413, corsHeaders);
  }
  if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
    return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
  }

  const body = parsed.payload;
  const updates = [];
  const acked = {};
  const now = Date.now();

  if (body.maxBugId !== undefined && body.maxBugId !== null) {
    const val = Number(body.maxBugId);
    if (!Number.isInteger(val) || val < 0) {
      return jsonResponse({ error: "Invalid maxBugId" }, 400, corsHeaders);
    }
    updates.push(["bug_reports", null, val]);
    acked.maxBugId = val;
  }
  if (body.maxAnomalyId !== undefined && body.maxAnomalyId !== null) {
    const val = Number(body.maxAnomalyId);
    if (!Number.isInteger(val) || val < 0) {
      return jsonResponse({ error: "Invalid maxAnomalyId" }, 400, corsHeaders);
    }
    updates.push(["anomaly_reports", null, val]);
    acked.maxAnomalyId = val;
  }
  if (body.latestUnknownAt !== undefined && body.latestUnknownAt !== null) {
    if (typeof body.latestUnknownAt !== "string" || body.latestUnknownAt.length > 64) {
      return jsonResponse({ error: "Invalid latestUnknownAt" }, 400, corsHeaders);
    }
    updates.push(["unknown_signatures", body.latestUnknownAt, null]);
    acked.latestUnknownAt = body.latestUnknownAt;
  }
  if (body.latestRefreshAt !== undefined && body.latestRefreshAt !== null) {
    const val = Number(body.latestRefreshAt);
    if (!Number.isInteger(val) || val < 0) {
      return jsonResponse({ error: "Invalid latestRefreshAt" }, 400, corsHeaders);
    }
    updates.push(["study_guide_refresh", null, val]);
    acked.latestRefreshAt = val;
  }

  if (updates.length === 0) {
    return jsonResponse({ error: "At least one triage cursor field is required" }, 400, corsHeaders);
  }

  try {
    for (const [kind, cursorText, cursorInt] of updates) {
      await env.DB.prepare(
        `INSERT INTO triage_cursors (kind, cursor_text, cursor_int, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(kind) DO UPDATE SET
           cursor_text = COALESCE(excluded.cursor_text, triage_cursors.cursor_text),
           cursor_int = COALESCE(excluded.cursor_int, triage_cursors.cursor_int),
           updated_at = excluded.updated_at`
      ).bind(kind, cursorText, cursorInt, now).run();
    }
    return jsonResponse({ success: true, acked, updatedAt: now }, 200, corsHeaders);
  } catch (_) {
    return jsonResponse({ error: "Failed to acknowledge triage cursors" }, 500, corsHeaders);
  }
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
  let rowIndex = 0;

  for (const row of results || []) {
    const currentRowIdx = rowIndex;
    rowIndex += 1;
    const rowId = Number(row.id || 0);
    const createdAtMs = typeof row.created_at === "number" ? row.created_at : 0;
    if (createdAtMs > latestCreatedAt) {
      latestCreatedAt = createdAtMs;
    }
    let payload = null;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = null;
    }
    const rowContributor = typeof payload?.contributorDigest === "string" ? payload.contributorDigest.trim() : "";
    const questions = Array.isArray(payload?.questions) ? payload.questions : [];
    for (const q of questions) {
      if (!q) continue;
      const qText = String(q.question || q.qRaw || "").trim();
      const ansText = String(q.answer ?? q.ansRaw ?? "").trim();
      if (!qText) continue;
      const qTextNorm = qText.toLowerCase();
      const ansTextNorm = ansText.toLowerCase();
      const key = `${qTextNorm}::${ansTextNorm}`;
      const qChoices = sanitizeRelayOptionList(q.choices, 20);
      const qWrongAnswers = sanitizeRelayOptionList(q.wrongAnswers, 50);
      const isVerifiedItem = Boolean(q.verified) && Boolean(ansText) && !Boolean(q.deduced);
      const evType = q.evidenceType || row.evidence_type || "moodle_review";
      const contribToken = (typeof q.contributorDigest === "string" && q.contributorDigest.trim())
        || rowContributor
        || `anon-row:${rowId || currentRowIdx}`;
      const existing = deduped.get(key);
      if (existing) {
        existing.confirmations = (existing.confirmations || 1) + 1;
        existing.choices = mergeRelayOptionLists(existing.choices, qChoices, 20);
        existing.wrongAnswers = mergeRelayOptionLists(existing.wrongAnswers, qWrongAnswers, 50);
        existing.wrongAnswerEvidence = Boolean(existing.wrongAnswerEvidence || q.wrongAnswerEvidence);
        if (isVerifiedItem) existing.verified = true;
        existing._contributors.add(contribToken);
        existing.distinctContributors = existing._contributors.size;
        if (createdAtMs > existing._maxCreatedAt) existing._maxCreatedAt = createdAtMs;
        if (rowId > existing._maxRowId) existing._maxRowId = rowId;
        if (currentRowIdx < existing._minOrderIdx) existing._minOrderIdx = currentRowIdx;
        if (isVerifiedItem && evType === "moodle_review") existing._hasLiveMoodleReview = true;
        continue;
      }
      const contributors = new Set([contribToken]);
      deduped.set(key, {
        question: qText,
        answer: ansText,
        choices: qChoices,
        wrongAnswers: qWrongAnswers,
        wrongAnswerEvidence: Boolean(q.wrongAnswerEvidence),
        verified: isVerifiedItem,
        isAiSuggestion: Boolean(q.isAiSuggestion),
        source: q.source || row.source || "community_relay",
        evidenceType: evType,
        originType: q.originType || "quiz",
        originLabel: q.originLabel || "Quiz",
        confirmations: 1,
        distinctContributors: contributors.size,
        submittedAt: payload?.submittedAt || new Date(createdAtMs || Date.now()).toISOString(),
        _contributors: contributors,
        _qTextNorm: qTextNorm,
        _maxCreatedAt: createdAtMs,
        _maxRowId: rowId,
        _minOrderIdx: currentRowIdx,
        _hasLiveMoodleReview: isVerifiedItem && evType === "moodle_review",
      });
    }
  }

  // Consensus-gated cross-record cleanup: when a newer moodle_review verified answer
  // has >= 2 distinct contributors, strip that recovered answer from older unanswered
  // rows' wrongAnswers for the same question.
  const verifiedRecoveriesByQ = new Map();
  for (const entry of deduped.values()) {
    if (entry.verified && entry.answer && entry._hasLiveMoodleReview && entry.distinctContributors >= 2) {
      let list = verifiedRecoveriesByQ.get(entry._qTextNorm);
      if (!list) {
        list = [];
        verifiedRecoveriesByQ.set(entry._qTextNorm, list);
      }
      list.push(entry);
    }
  }

  const questionsList = [];
  for (const entry of deduped.values()) {
    if (!entry.answer && entry.wrongAnswers.length > 0) {
      const recoveries = verifiedRecoveriesByQ.get(entry._qTextNorm);
      if (recoveries && recoveries.length > 0) {
        const stripNorms = new Set();
        for (const rec of recoveries) {
          const isNewer =
            (rec._maxRowId && entry._maxRowId && rec._maxRowId > entry._maxRowId) ||
            (rec._maxCreatedAt && entry._maxCreatedAt && rec._maxCreatedAt > entry._maxCreatedAt) ||
            (rec._maxRowId === entry._maxRowId && rec._maxCreatedAt === entry._maxCreatedAt && rec._minOrderIdx < entry._minOrderIdx);
          if (isNewer) {
            const norm = normalizeChoiceForContradiction(rec.answer);
            if (norm) stripNorms.add(norm);
          }
        }
        if (stripNorms.size > 0) {
          entry.wrongAnswers = entry.wrongAnswers.filter(
            (w) => !stripNorms.has(normalizeChoiceForContradiction(w))
          );
        }
      }
    }
    const {
      _contributors,
      _qTextNorm,
      _maxCreatedAt,
      _maxRowId,
      _minOrderIdx,
      _hasLiveMoodleReview,
      ...publicEntry
    } = entry;
    questionsList.push(publicEntry);
  }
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
        "Cache-Control": "public, max-age=60, s-maxage=120",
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

const RELAY_PROMPT_LEAK_MARKERS = [
  "[Context: Course Code:",
  "Act as an expert academic assistant",
  "[CONFIRMED WRONG ANSWERS",
  "[DETECTED ANSWER IN DATABASE]",
  "[Fill-in-the-Blank",
  "Instructions: Answer ONLY",
  "[Course:",
];

const RELAY_XSS_RE = /<\s*\/?\s*script\b|javascript:|vbscript:|on(?:load|error)\s*=/i;

function sanitizeRelayOptionList(rawList, maxItems = 50) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    let text = "";
    if (typeof raw === "string") {
      text = raw.trim();
    } else if (raw && typeof raw === "object" && typeof raw.text === "string") {
      text = raw.text.trim();
    } else {
      continue;
    }
    if (!text || text.length > 500) continue;
    if (RELAY_XSS_RE.test(text)) continue;
    if (RELAY_PROMPT_LEAK_MARKERS.some((marker) => text.includes(marker))) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function mergeRelayOptionLists(baseList, extraList, maxItems = 50) {
  return sanitizeRelayOptionList([...(baseList || []), ...(extraList || [])], maxItems);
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
    const adminCorsHeaders = {
      "Cache-Control": "no-store",
    };

    const url = new URL(request.url);
    const path = url.pathname;
    const isPrivilegedPath =
      path === "/v1/export" ||
      path === "/export" ||
      path === "/v1/export/ack" ||
      path === "/export/ack" ||
      path.startsWith("/v1/triage/") ||
      path.startsWith("/admin/");

    if (
      request.method === "OPTIONS" &&
      (path === "/v1/portal-views" || path === "/v1/portal/site-rating" || path === "/v1/portal/course-usefulness")
    ) {
      const allowedOrigin = getAllowedPortalOrigin(env);
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": allowedOrigin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Vary": "Origin",
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    const isCommunityPath =
      path === "/v1/guest/verify" ||
      path === "/v1/guest/reroll" ||
      path === "/v1/comments" ||
      path.startsWith("/v1/comments/") ||
      path === "/v1/requests" ||
      path.startsWith("/v1/requests/") ||
      path === "/v1/submissions" ||
      path === "/v1/contact" ||
      path.startsWith("/v1/contact/") ||
      path === "/v1/community/flag" ||
      path === "/v1/community/summary" ||
      path === "/v1/gifs/search" ||
      path === "/v1/gifs/trending" ||
      path.startsWith("/v1/media/");

    const isAdminCommunityPath = path.startsWith("/admin/community/");
    const adminCommunityCorsHeaders = isAdminCommunityPath
      ? getAdminCommunityCorsHeaders(request, env)
      : adminCorsHeaders;

    if (request.method === "OPTIONS" && isAdminCommunityPath) {
      return new Response(null, { status: 204, headers: adminCommunityCorsHeaders });
    }

    if (request.method === "OPTIONS" && isCommunityPath) {
      return new Response(null, { status: 204, headers: getCommunityCorsHeaders(env) });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: isPrivilegedPath ? adminCorsHeaders : corsHeaders });
    }

    if ((request.method === "GET" || request.method === "HEAD") && path === "/v1/og") {
      return handleDynamicOgImage(request, env);
    }

    if (request.method === "GET" && path === "/v1/gifs/search") {
      return handleGifProxy(request, env, "search");
    }

    if (request.method === "GET" && path === "/v1/gifs/trending") {
      return handleGifProxy(request, env, "trending");
    }

    const publicMediaMatch = path.match(/^\/v1\/media\/(m_[a-zA-Z0-9_-]{4,48})$/);
    if (request.method === "GET" && publicMediaMatch) {
      return handleGetPublicMedia(request, env, publicMediaMatch[1]);
    }

    if (request.method === "POST" && path === "/v1/guest/verify") {
      return handleGuestVerify(request, env);
    }

    if (request.method === "POST" && path === "/v1/guest/reroll") {
      return handleGuestReroll(request, env);
    }

    if (request.method === "GET" && path === "/v1/comments") {
      return handleGetComments(request, env);
    }

    if (request.method === "POST" && path === "/v1/comments") {
      return handleCreateComment(request, env);
    }

    const commentVoteMatch = path.match(/^\/v1\/comments\/([a-zA-Z0-9_-]{4,64})\/vote$/);
    if (request.method === "POST" && commentVoteMatch) {
      return handleVoteComment(request, env, commentVoteMatch[1]);
    }

    const commentIdMatch = path.match(/^\/v1\/comments\/([a-zA-Z0-9_-]{4,64})$/);
    if (request.method === "DELETE" && commentIdMatch) {
      return handleDeleteComment(request, env, commentIdMatch[1]);
    }

    if (request.method === "GET" && path === "/v1/requests") {
      return handleGetRequests(request, env);
    }

    if (request.method === "POST" && path === "/v1/requests") {
      return handleCreateRequest(request, env);
    }

    const requestVoteMatch = path.match(/^\/v1\/requests\/([a-zA-Z0-9_-]{4,64})\/vote$/);
    if (request.method === "POST" && requestVoteMatch) {
      return handleVoteRequest(request, env, requestVoteMatch[1]);
    }

    if (request.method === "GET" && path === "/v1/community/summary") {
      return handleCommunitySummary(request, env);
    }

    if (request.method === "POST" && path === "/v1/community/flag") {
      return handleCommunityFlag(request, env);
    }

    if (request.method === "POST" && path === "/v1/submissions") {
      return handleCreatePortalSubmission(request, env);
    }

    if (request.method === "POST" && path === "/v1/contact") {
      return handleCreateContactMessage(request, env);
    }

    const contactFileMatch = path.match(/^\/v1\/contact\/(tk_[a-f0-9]{10,24})\/files\/(tf_[a-zA-Z0-9_-]{6,32})$/);
    if (request.method === "GET" && contactFileMatch) {
      return handleGetContactTicketFile(request, env, contactFileMatch[1], contactFileMatch[2]);
    }

    const contactReplyMatch = path.match(/^\/v1\/contact\/(tk_[a-f0-9]{10,24})\/reply$/);
    if (request.method === "POST" && contactReplyMatch) {
      return handleReplyContactTicket(request, env, contactReplyMatch[1]);
    }

    const contactGetMatch = path.match(/^\/v1\/contact\/(tk_[a-f0-9]{10,24})$/);
    if (request.method === "GET" && contactGetMatch) {
      return handleGetContactTicket(request, env, contactGetMatch[1]);
    }

    const adminTicketFileMatch = path.match(/^\/admin\/community\/messages\/(tk_[a-f0-9]{10,24})\/files\/(tf_[a-zA-Z0-9_-]{6,32})$/);
    if (request.method === "GET" && adminTicketFileMatch) {
      return handleAdminGetTicketFile(request, env, adminCommunityCorsHeaders, adminTicketFileMatch[1], adminTicketFileMatch[2]);
    }

    const adminTicketReplyMatch = path.match(/^\/admin\/community\/messages\/(tk_[a-f0-9]{10,24})\/reply$/);
    if (request.method === "POST" && adminTicketReplyMatch) {
      return handleAdminReplyContactTicket(request, env, adminCommunityCorsHeaders, adminTicketReplyMatch[1]);
    }

    if (request.method === "GET" && path === "/admin/community/recent") {
      return handleAdminCommunityRecent(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "GET" && path === "/admin/community/flagged") {
      return handleAdminCommunityFlagged(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "POST" && path === "/admin/community/moderate") {
      return handleAdminCommunityModerate(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "POST" && path === "/admin/community/post") {
      return handleAdminCommunityPost(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "GET" && path === "/admin/community/mod-feed") {
      return handleAdminCommunityModFeed(request, env, adminCommunityCorsHeaders);
    }

    const modThreadMatch = path.match(/^\/admin\/community\/thread\/(c_[a-zA-Z0-9_-]{4,48})$/);
    if (request.method === "GET" && modThreadMatch) {
      return handleAdminCommunityThread(request, env, adminCommunityCorsHeaders, modThreadMatch[1]);
    }

    if (request.method === "POST" && path === "/admin/community/review-ack") {
      return handleAdminCommunityReviewAck(request, env, adminCommunityCorsHeaders);
    }

    const adminMediaMatch = path.match(/^\/admin\/community\/media\/(m_[a-zA-Z0-9_-]{4,48})$/);
    if (request.method === "GET" && adminMediaMatch) {
      return handleAdminGetMedia(request, env, adminCommunityCorsHeaders, adminMediaMatch[1]);
    }

    if (request.method === "GET" && path === "/admin/community/health") {
      return handleAdminCommunityHealth(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "POST" && path === "/admin/community/pause") {
      return handleAdminCommunityPause(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "POST" && path === "/admin/community/settings") {
      return handleAdminCommunitySettings(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "GET" && path === "/admin/community/backup") {
      return handleAdminCommunityBackup(request, env, adminCommunityCorsHeaders);
    }

    if (request.method === "GET" && path === "/admin/community/submissions") {
      return handleAdminListSubmissions(request, env, adminCommunityCorsHeaders);
    }

    const subFileMatch = path.match(/^\/admin\/community\/submissions\/(s_[a-zA-Z0-9_-]{4,48})\/files\/(f_[a-zA-Z0-9_-]{4,48})$/);
    if (request.method === "GET" && subFileMatch) {
      return handleAdminDownloadSubmissionFile(request, env, adminCommunityCorsHeaders, subFileMatch[1], subFileMatch[2]);
    }

    const subStatusMatch = path.match(/^\/admin\/community\/submissions\/(s_[a-zA-Z0-9_-]{4,48})\/status$/);
    if (request.method === "POST" && subStatusMatch) {
      return handleAdminUpdateSubmissionStatus(request, env, adminCommunityCorsHeaders, subStatusMatch[1]);
    }

    const subInspectMatch = path.match(/^\/admin\/community\/submissions\/(s_[a-zA-Z0-9_-]{4,48})$/);
    if (request.method === "GET" && subInspectMatch) {
      return handleAdminInspectSubmission(request, env, adminCommunityCorsHeaders, subInspectMatch[1]);
    }

    if (request.method === "POST" && path === "/v1/portal-views") {
      return handlePortalView(request, env);
    }

    if (request.method === "GET" && path === "/v1/portal-stats") {
      return handlePortalStats(request, env, corsHeaders);
    }

    if (request.method === "POST" && path === "/v1/portal/site-rating") {
      return handlePortalSiteRating(request, env);
    }

    if (request.method === "POST" && path === "/v1/portal/course-usefulness") {
      return handlePortalCourseUsefulness(request, env);
    }

    if (request.method === "GET" && path === "/v1/portal/ratings-summary") {
      return handlePortalRatingsSummary(env, corsHeaders);
    }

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
      return handleDatabaseExport(request, env, adminCorsHeaders);
    }

    if (request.method === "POST" && (path === "/v1/export/ack" || path === "/export/ack")) {
      return handleDatabaseExportAck(request, env, adminCorsHeaders);
    }

    if (request.method === "GET" && path === "/v1/triage/export") {
      return handleTriageExport(request, env, adminCorsHeaders);
    }

    if (request.method === "POST" && path === "/v1/triage/ack") {
      return handleTriageAck(request, env, adminCorsHeaders);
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

    if (request.method === "POST" && (path === "/admin/flags" || path === "/admin/killswitch" || path === "/admin/config")) {
      const adminKey = String(env.ADMIN_KEY || env.ADMIN_SECRET || "").trim();
      if (!adminKey) {
        return jsonResponse({ error: "Admin endpoint is not configured" }, 503, adminCorsHeaders);
      }
      const authHeader = request.headers.get("Authorization") || "";
      const secret = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (!secret || !timingSafeEqual(secret, adminKey)) {
        return jsonResponse({ error: "Unauthorized: Invalid admin secret" }, 401, adminCorsHeaders);
      }
      const parsed = await readBoundedJson(request, 65_536);
      if (parsed.tooLarge) {
        return jsonResponse({ error: "Admin request is too large" }, 413, adminCorsHeaders);
      }
      if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
        return jsonResponse({ error: "Invalid JSON request" }, 400, adminCorsHeaders);
      }
      const body = parsed.payload;
      try {
        if (env.DB) {
          if (body.flags && typeof body.flags === "object" && !Array.isArray(body.flags)) {
            for (const [k, v] of Object.entries(body.flags)) {
              await env.DB.prepare(`
                INSERT INTO feature_flags (key, value, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
              `).bind(k, String(v), Date.now()).run();
            }
          }
          if (typeof body.killSwitch !== "undefined") {
            await env.DB.prepare(`
              INSERT INTO feature_flags (key, value, updated_at)
              VALUES ('killSwitch', ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).bind(String(body.killSwitch), Date.now()).run();
          }
          const configSections = ["selectors", "rules", "themeVars", "cssRules", "userscriptNotice"];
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
        invalidateIsolateReadCache(env, "public_");
        if (path === "/admin/config") {
          return handlePublicConfig(env, adminCorsHeaders);
        }
        const updated = await resolveFeatureFlags(env);
        return jsonResponse({ status: "ok", flags: updated }, 200, adminCorsHeaders);
      } catch (_) {
        return jsonResponse({ error: "Failed to apply admin configuration" }, 500, adminCorsHeaders);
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
      return jsonResponse({ error: "Only POST requests are accepted for question submissions" }, 405, corsHeaders);
    }

    if (path !== "/") {
      return jsonResponse({ error: "Not found" }, 404, corsHeaders);
    }

    const rl = checkRateLimit("submit", getRateLimitKey(request), 60, 60_000);
    if (!rl.allowed) {
      return new Response(JSON.stringify({ error: "Too many requests. Please slow down." }), {
        status: 429,
        headers: { ...corsHeaders, "Content-Type": "application/json", "Retry-After": String(rl.retryAfterSeconds || 60) }
      });
    }

    const parsed = await readBoundedJson(request, 512 * 1024);
    if (parsed.tooLarge) {
      return jsonResponse({ error: "Submission payload is too large" }, 413, corsHeaders);
    }
    if (parsed.invalidJson || !parsed.payload || typeof parsed.payload !== "object" || Array.isArray(parsed.payload)) {
      return jsonResponse({ error: "Invalid JSON request" }, 400, corsHeaders);
    }
    const payload = parsed.payload;

    try {
      const clientVersion = request.headers.get("X-AMAES-Client-Version") || payload.clientVersion;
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

      const subjectCode = String(payload.subjectCode || payload.subject || "").trim().toUpperCase();
      if (!subjectCode || !/^[A-Z0-9_-]{2,16}$/.test(subjectCode)) {
        return jsonResponse({ error: "Invalid subject code format" }, 400, corsHeaders);
      }

      if (await isCourseAnswerSharingDisabled(env, subjectCode)) {
        return jsonResponse({
          error: "Answer sharing is disabled for courses with restricted quiz review",
          subjectCode,
          code: "course_reviewability_restricted"
        }, 403, corsHeaders);
      }

      const questions = payload.questions;
      if (!Array.isArray(questions) || questions.length === 0) {
        return jsonResponse({ error: "Payload questions array cannot be empty" }, 400, corsHeaders);
      }

      const validQuestions = [];
      for (const q of questions) {
        if (!q) continue;
        const ans = (q.answer || q.ansRaw || '').trim();
        const que = (q.question || q.qRaw || '').trim();
        if (!que || que.length > 2_000 || ans.length > 500) continue;
        const sanitizedWrongAnswers = sanitizeRelayOptionList(q.wrongAnswers, 50);
        const sanitizedChoices = sanitizeRelayOptionList(q.choices, 20);
        const isReviewElimination = payload.source === "review_screen" &&
          q.evidenceType === "moodle_review_elimination" &&
          sanitizedWrongAnswers.length >= 1;
        if (!ans && !isReviewElimination) continue;
        const isWrong = hasWrongAnswerContradiction(q, ans);
        if (isWrong) continue;
        validQuestions.push({
          ...q,
          _sanitizedAnswer: ans,
          _sanitizedChoices: sanitizedChoices,
          _sanitizedWrongAnswers: sanitizedWrongAnswers,
        });
      }
      if (validQuestions.length === 0) {
        return jsonResponse({ error: "No verified answers found in payload" }, 400, corsHeaders);
      }

      if (!env.DB) {
        return jsonResponse({ error: "Relay database binding is not configured" }, 503, corsHeaders);
      }

      const rawContributionId = typeof payload.contributionId === "string" ? payload.contributionId.trim() : "";
      const contributionId = rawContributionId && rawContributionId.length <= 128 ? rawContributionId : "";
      if (contributionId) {
        const seenSet = getContributionDedupeSet(env.DB);
        if (seenSet && seenSet.has(contributionId)) {
          return jsonResponse({
            success: true,
            stored: "d1",
            duplicate: true,
            count: validQuestions.length,
            subjectCode: subjectCode
          }, 200, corsHeaders);
        }

        const selectStmt = env.DB.prepare(
          `SELECT contribution_id FROM community_submission_dedupe WHERE contribution_id = ? LIMIT 1`
        ).bind(contributionId);
        const existingDedupe = selectStmt && typeof selectStmt.first === "function"
          ? await selectStmt.first()
          : null;
        if (existingDedupe && existingDedupe.contribution_id) {
          rememberContributionId(env.DB, contributionId);
          return jsonResponse({
            success: true,
            stored: "d1",
            duplicate: true,
            count: validQuestions.length,
            subjectCode: subjectCode
          }, 200, corsHeaders);
        }
      }

      const rawContributorId = String(
        request.headers.get("X-AMAES-Installation") || payload.contributorId || ""
      ).trim();
      const contributorDigest = rawContributorId
        ? (await hashOwnerToken(rawContributorId)).slice(0, 16)
        : "";

      const submissionPayload = {
        subjectCode: subjectCode,
        totalQuestions: validQuestions.length,
        source: payload.source || "background_harvester",
        submittedAt: new Date().toISOString(),
        ...(contributorDigest ? { contributorDigest } : {}),
        ...(clientVersion ? { clientVersion: String(clientVersion).slice(0, 32) } : {}),
        questions: validQuestions.map(q => ({
          question: q.question || q.qRaw,
          answer: q.answer ?? q.ansRaw ?? "",
          choices: q._sanitizedChoices,
          questionType: q.questionType || (q._sanitizedChoices.length > 0 ? "multichoice" : "shortanswer"),
          wrongAnswers: q._sanitizedWrongAnswers,
          wrongAnswerEvidence: Boolean(q.wrongAnswerEvidence || q.evidenceType === "moodle_review_elimination"),
          verified: Boolean(q.verified) && Boolean(q._sanitizedAnswer) && !Boolean(q.deduced),
          isAiSuggestion: Boolean(q.isAiSuggestion || (q.source && String(q.source).toLowerCase().includes('gemini'))),
          source: q.source || payload.source || "community_contribution",
          evidenceType: q.evidenceType || payload.evidenceType || "community_report",
          originType: q.originType || "quiz",
          originLabel: q.originLabel || q.quizTitle || "Quiz"
        }))
      };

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

      return jsonResponse({
        success: true,
        stored: "d1",
        count: validQuestions.length,
        subjectCode: subjectCode
      }, 200, corsHeaders);

    } catch (_) {
      return jsonResponse({ error: "Internal server error" }, 500, corsHeaders);
    }
  },

  async scheduled(_controller, env) {
    if (!env.DB) return;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoff30dIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();
    const cutoff90dIso = new Date(nowMs - 90 * 24 * 60 * 60 * 1000).toISOString();
    const cutoff90dMs = nowMs - 90 * 24 * 60 * 60 * 1000;
    const staleInFlightIso = new Date(nowMs - 5 * 60 * 1000).toISOString();
    const safeRun = async (stmt) => {
      try {
        await stmt.run();
      } catch (_) {
        // Scheduled cleanup is best-effort; no key material or request data is logged.
      }
    };

    await safeRun(
      env.DB.prepare("DELETE FROM contributor_gemini_keys WHERE last_activity_at < ?").bind(cutoff30dIso)
    );
    await safeRun(
      env.DB.prepare(
        "UPDATE contributor_gemini_keys SET in_flight_count = 0, updated_at = ? WHERE in_flight_count > 0 AND updated_at < ?"
      ).bind(nowIso, staleInFlightIso)
    );
    await safeRun(
      env.DB.prepare(
        "DELETE FROM contributor_owner_usage WHERE owner_hash NOT IN (SELECT DISTINCT owner_hash FROM contributor_gemini_keys)"
      )
    );
    await safeRun(
      env.DB.prepare("DELETE FROM account_transfer_requests WHERE requested_at < ?").bind(nowMs - 24 * 60 * 60 * 1000)
    );
    await safeRun(
      env.DB.prepare(
        "DELETE FROM community_submissions WHERE status = 'exported' AND exported_at IS NOT NULL AND exported_at < ?"
      ).bind(nowMs - 7 * 24 * 60 * 60 * 1000)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM community_submission_dedupe WHERE created_at < ?").bind(nowMs - 30 * 24 * 60 * 60 * 1000)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM telemetry_events WHERE created_at < ?").bind(cutoff90dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM reported_unknown_signatures WHERE reported_at < ?").bind(cutoff90dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM bug_reports WHERE created_at < ?").bind(cutoff90dMs)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM anomaly_reports WHERE created_at < ?").bind(cutoff90dMs)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM course_reviewability_reports WHERE reported_at < ?").bind(cutoff90dMs)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM study_guide_refresh_requests WHERE requested_at < ?").bind(cutoff90dMs)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM portal_view_dedupe WHERE expires_at < ?").bind(nowMs)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM portal_submission_files WHERE created_at < ?").bind(cutoff30dIso)
    );
    const cutoffMediaIso = new Date(nowMs - COMMUNITY_MEDIA_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const cutoff7dIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
    const cutoff30dDay = getUtcDayKey(nowMs - 30 * 24 * 60 * 60 * 1000);
    await safeRun(
      env.DB.prepare(
        "UPDATE community_comments SET media_status = 'expired', media_url = '' WHERE media_type = 'image_upload' AND created_at < ? AND media_status != 'expired'"
      ).bind(cutoffMediaIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM community_media WHERE created_at < ?").bind(cutoffMediaIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM community_media WHERE status = 'rejected' AND created_at < ?").bind(cutoff7dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM relay_daily_counters WHERE day < ?").bind(cutoff30dDay)
    );
    const cutoff180dIso = new Date(nowMs - 180 * 24 * 60 * 60 * 1000).toISOString();
    await safeRun(
      env.DB.prepare("DELETE FROM maintainer_ticket_files WHERE created_at < ?").bind(cutoff30dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM maintainer_messages WHERE status = 'deleted' AND updated_at < ?").bind(cutoff30dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM maintainer_messages WHERE status = 'archived' AND updated_at < ?").bind(cutoff180dIso)
    );
    await safeRun(
      env.DB.prepare("DELETE FROM maintainer_ticket_replies WHERE ticket_id NOT IN (SELECT id FROM maintainer_messages)")
    );
    await safeRun(
      env.DB.prepare("DELETE FROM maintainer_ticket_files WHERE ticket_id NOT IN (SELECT id FROM maintainer_messages)")
    );
  }
};
