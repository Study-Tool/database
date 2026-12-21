#!/usr/bin/env node
/**
 * Pulls a sanitized JSON backup of D1 community tables (comments, course requests,
 * and monthly portal stats) from GET /admin/community/backup.
 * Contains ZERO secrets, ZERO IP/guest hashes, and ZERO binary blobs.
 */
import fs from 'node:fs';
import path from 'node:path';

const RELAY_BASE_URL = String(
  process.env.RELAY_BASE_URL || 'https://amaes-community-relay.study-tool-amaes-relay.workers.dev'
).replace(/\/+$/, '');
const AUTH_SECRET = String(process.env.EXPORT_SECRET || process.env.AMAES_MOD_KEY || '').trim();
const OUT_FILE = path.resolve(process.argv[2] || 'community-backup.json');

if (!AUTH_SECRET) {
  console.error('Missing EXPORT_SECRET or AMAES_MOD_KEY environment variable.');
  process.exit(1);
}

async function main() {
  const res = await fetch(`${RELAY_BASE_URL}/admin/community/backup`, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${AUTH_SECRET}`
    },
    signal: AbortSignal.timeout(30000)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`Backup request failed: HTTP ${res.status} ${errText.slice(0, 200)}`);
    process.exit(1);
  }

  const data = await res.json();
  if (!data || data.schemaVersion !== 1 || !Array.isArray(data.comments)) {
    console.error('Backup payload failed schema validation.');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  console.log(
    `Saved sanitized D1 community backup to ${OUT_FILE} ` +
    `(${data.counts?.comments || 0} comments, ${data.counts?.requests || 0} requests, ${data.counts?.portalStatsRows || 0} stats rows).`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
