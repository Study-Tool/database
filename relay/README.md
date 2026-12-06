# Free Background Serverless Relay (Cloudflare Worker)

Enables zero-friction, background submission of verified answers, anomaly telemetry, and encrypted multi-provider AI key sharing directly from students' browser extensions without requiring students to log in or create a GitHub account.

## Deployment Overview

1. Create the Cloudflare D1 database and apply migrations from `database/migrations/`:
   ```sh
   wrangler d1 create amaes-community-relay
   wrangler d1 migrations apply amaes-community-relay --remote
   ```
2. Set the returned `database_id` in `database/relay/wrangler.toml` under `[[d1_databases]]`.
3. Configure Wrangler secrets:
   - `EXPORT_SECRET`: shared secret used by `GET /v1/export` and `POST /v1/export/ack`
   - `GEMINI_KEY_ENCRYPTION_SECRET`: server-side secret used to derive the AES-GCM key for encrypted contributor keys
   - Optional shared fallback keys: `GEMINI_SHARED_KEY_1`, `GEMINI_SHARED_KEY_2`, `GEMINI_SHARED_KEY_3`
4. Deploy the worker from `database/relay/`:
   ```sh
   wrangler deploy
   ```

## Client compatibility and privacy

The relay checks `X-AMAES-Client-Version` against `MIN_CLIENT_VERSION` when `REQUIRE_CLIENT_VERSION = "true"`. Older clients receive `426 Upgrade Required` with the official update URL (`https://study-tool-amaes.pages.dev/#install-step`).

The relay does not collect IP addresses or personally identifiable account data. `/ping` is a stateless health response, `/version` exposes compatibility metadata, and `/v1/config` exposes dynamic links, feature flags, and remote rules (default `copyCardCollapseMinItems: 5`).

Repository links:
- Extension: [Study-Tool/amaes](https://github.com/Study-Tool/amaes)
- Database: [Study-Tool/database](https://github.com/Study-Tool/database)

## Shared AI fallback and opt-in contributor key sharing

The relay exposes `POST /ai` for unified shared-AI routing and opt-in encrypted contributor key proxying.

### Supported providers

`POST /keys/register` and `POST /ai` support:

- `gemini` (default): keys matching `AIza...`, default model `gemini-2.0-flash`
- `anthropic`: keys matching `sk-ant-...`, default model `claude-3-5-haiku-latest`
- `openai`: keys matching `sk-...` (excluding `sk-ant-`), default model `gpt-4o-mini`
- `openai_compatible`: arbitrary secret (`8..512` chars), requires a public `https://` `baseUrl` (localhost, loopback, link-local, IPv6 literals, and private IP ranges are rejected to prevent SSRF) and optional/default `modelHint`

### Contributor key lifecycle and 30-minute inactivity window

Create D1 tables with migrations `0001` through `0004` (`0004_multiprovider_contributor_keys.sql` adds `provider`, `model_hint`, `base_url`, `paused_by_owner`, `cooldown_until`, and `idx_contributor_keys_provider_pool`). The relay never logs, returns, or forwards raw keys or `owner_hash` except in the upstream provider authentication header for the active request.

Registration requires:
- `consent: true` as explicit opt-in;
- a valid provider API key (`apiKey` or `geminiKey`);
- a random owner token (`32..256` chars) sent strictly in the `X-AMAES-Owner-Token` header; and
- one mode: `private`, `contributor`, or `community`.

Example registration request:

```json
{
  "provider": "gemini",
  "apiKey": "<user-supplied-key>",
  "modelHint": "gemini-2.0-flash",
  "consent": true,
  "mode": "contributor"
}
```

Key sharing behavior:
- A newly registered key starts with `last_activity_at = now` and is **not** available to community borrowers until the owner has been inactive for **30 minutes** (`CONTRIBUTOR_INACTIVITY_MS = 30 * 60 * 1000`).
- Calling `POST /keys/activity` (with optional `paused: true` / `false`) or making an owner request (`mode: "private"` or `"contributor"`) on `POST /ai` immediately updates `last_activity_at` (and `paused_by_owner`), immediately excluding the key from the 30-minute idle community pool.
- Calling `POST /keys/revoke` or `POST /keys/delete` with `X-AMAES-Owner-Token` immediately disables or removes the key.
- Inactive keys older than 30 days are cleaned up automatically by the scheduled cron handler.

### Unified `POST /ai` routing

- When `mode` is `"private"` or `"contributor"`: requires `keyId` and `X-AMAES-Owner-Token`, updates owner activity immediately, and proxies the request to the registered provider.
- When `mode` is omitted or `"community"`: requires `X-AMAES-Installation`, enforces per-installation and global burst limits, tries configured `GEMINI_SHARED_KEY_1..3` first (for `gemini` or unspecified provider), and seamlessly falls back to the 30-minute-idle D1 contributor pool across all supported providers ordered by `in_flight_count ASC, last_activity_at ASC`.
- Up to 3 eligible non-quarantined contributor keys are tried on transient `429`/`5xx` responses; `cooldown_until` is persisted in D1 on `429`/`5xx`, and `401`/`403` auth failures persist a long cooldown and auto-revoke the dead key.
- Each key allows `1` concurrent `in_flight_count` reservation, released atomically in `try/finally`.
- Responses return only `{ success: true, text, provider, modelUsed }` with zero key or owner metadata.
