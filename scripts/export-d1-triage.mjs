#!/usr/bin/env node
import fs from "node:fs";

const relayBaseUrl = (process.env.RELAY_BASE_URL || "").replace(/\/+$/, "");
const exportSecret = process.env.EXPORT_SECRET || "";

if (!relayBaseUrl || !exportSecret) {
  console.error("Missing RELAY_BASE_URL or EXPORT_SECRET environment variables.");
  process.exit(1);
}

const args = process.argv.slice(2);
function getArgValue(flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

const shouldAck = args.includes("--ack");
const kind = getArgValue("--kind", "all");
const limit = getArgValue("--limit", "100");
const outputFile = getArgValue("--output", "");

const params = new URLSearchParams();
if (kind) params.set("kind", kind);
if (limit) params.set("limit", limit);

const exportRes = await fetch(`${relayBaseUrl}/v1/triage/export?${params.toString()}`, {
  headers: {
    Authorization: `Bearer ${exportSecret}`,
    Accept: "application/json",
  },
});

if (!exportRes.ok) {
  const errText = await exportRes.text();
  console.error(`Triage export failed (${exportRes.status}): ${errText}`);
  process.exit(1);
}

const payload = await exportRes.json();
const bugReports = Array.isArray(payload?.bugReports) ? payload.bugReports : [];
const anomalyReports = Array.isArray(payload?.anomalyReports) ? payload.anomalyReports : [];
const unknownSignatures = Array.isArray(payload?.unknownSignatures) ? payload.unknownSignatures : [];
const studyGuideRefreshRequests = Array.isArray(payload?.studyGuideRefreshRequests)
  ? payload.studyGuideRefreshRequests
  : [];

const refreshCourses = Array.from(
  new Set(
    studyGuideRefreshRequests
      .map((item) => String(item?.subjectCode || "").trim().toUpperCase())
      .filter((code) => /^[A-Z0-9_-]{2,16}$/.test(code))
  )
);

const cursors = payload?.cursors || {};
let ackResult = null;

if (shouldAck) {
  const ackBody = {};
  if (Number.isInteger(Number(cursors.maxBugId)) && Number(cursors.maxBugId) > 0) {
    ackBody.maxBugId = Number(cursors.maxBugId);
  }
  if (Number.isInteger(Number(cursors.maxAnomalyId)) && Number(cursors.maxAnomalyId) > 0) {
    ackBody.maxAnomalyId = Number(cursors.maxAnomalyId);
  }
  if (typeof cursors.latestUnknownAt === "string" && cursors.latestUnknownAt.length > 0) {
    ackBody.latestUnknownAt = cursors.latestUnknownAt;
  }
  if (Number.isInteger(Number(cursors.latestRefreshAt)) && Number(cursors.latestRefreshAt) > 0) {
    ackBody.latestRefreshAt = Number(cursors.latestRefreshAt);
  }

  if (Object.keys(ackBody).length > 0) {
    const ackRes = await fetch(`${relayBaseUrl}/v1/triage/ack`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${exportSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(ackBody),
    });
    if (!ackRes.ok) {
      const errText = await ackRes.text();
      console.error(`Triage ack failed (${ackRes.status}): ${errText}`);
      process.exit(1);
    }
    ackResult = await ackRes.json();
  }
}

const summary = {
  exportedAt: payload?.exportedAt || new Date().toISOString(),
  counts: {
    bugReports: bugReports.length,
    anomalyReports: anomalyReports.length,
    unknownSignatures: unknownSignatures.length,
    studyGuideRefreshRequests: studyGuideRefreshRequests.length,
  },
  study_guide_refresh_courses: refreshCourses,
  cursors,
  hasMore: Boolean(payload?.hasMore),
  acknowledged: Boolean(ackResult?.success),
  bugReports,
  anomalyReports,
  unknownSignatures,
  studyGuideRefreshRequests,
};

const formatted = JSON.stringify(summary, null, 2);
if (outputFile) {
  fs.writeFileSync(outputFile, formatted + "\n", "utf8");
}
if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(
    process.env.GITHUB_OUTPUT,
    `study_guide_refresh_courses=${JSON.stringify(refreshCourses)}\n` +
      `bug_report_count=${bugReports.length}\n` +
      `anomaly_report_count=${anomalyReports.length}\n` +
      `unknown_signature_count=${unknownSignatures.length}\n`
  );
}

console.log(formatted);
