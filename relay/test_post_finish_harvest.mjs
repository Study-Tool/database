import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const workerSource = fs
  .readFileSync(fileURLToPath(new URL("./worker.js", import.meta.url)), "utf8")
  .replace("export default {", "globalThis.worker = {");

const context = vm.createContext({
  Response,
  Request,
  URL,
  TextEncoder,
  TextDecoder,
  crypto: webcrypto,
  btoa,
  atob,
  fetch: async () => {
    throw new Error("Unexpected outbound network fetch during relay validation tests");
  },
});

vm.runInContext(workerSource, context, { filename: "worker.js" });
const worker = context.worker;
const corsHeaders = { "Access-Control-Allow-Origin": "*" };

function createMockDb(options = {}) {
  const insertedSubmissions = options.insertedSubmissions || [];
  const dedupeIds = options.dedupeIds || new Set();
  const omitMetaChanges = Boolean(options.omitMetaChanges);

  const db = {
    prepare(sql) {
      const normalizedSql = String(sql || "").replace(/\s+/g, " ").trim();
      return {
        async run() {
          return omitMetaChanges ? {} : { meta: { changes: 0 } };
        },
        bind(...params) {
          return {
            async first() {
              if (/FROM\s+community_submission_dedupe/i.test(normalizedSql)) {
                const cid = String(params[0] || "");
                return dedupeIds.has(cid) ? { contribution_id: cid } : null;
              }
              if (/SELECT\s+COUNT\(\*\)\s+AS\s+report_count/i.test(normalizedSql)) {
                return { report_count: 0, last_reported_at: null };
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              if (/INSERT\s+OR\s+IGNORE\s+INTO\s+community_submission_dedupe/i.test(normalizedSql)) {
                const cid = String(params[0] || "");
                const alreadyExists = dedupeIds.has(cid);
                if (!alreadyExists && cid) dedupeIds.add(cid);
                return omitMetaChanges ? {} : { meta: { changes: alreadyExists ? 0 : 1 } };
              }
              if (/INSERT\s+INTO\s+community_submission_dedupe/i.test(normalizedSql)) {
                const cid = String(params[0] || "");
                dedupeIds.add(cid);
                return omitMetaChanges ? {} : { meta: { changes: 1 } };
              }
              if (/INSERT\s+INTO\s+community_submissions/i.test(normalizedSql)) {
                insertedSubmissions.push({
                  subjectCode: params[0],
                  source: params[1],
                  evidenceType: params[2],
                  questionCount: params[3],
                  payload: JSON.parse(params[4]),
                });
                return omitMetaChanges ? {} : { meta: { changes: 1 } };
              }
              return omitMetaChanges ? {} : { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };

  return { db, insertedSubmissions, dedupeIds };
}

async function postSubmission(env, body) {
  const req = new Request("https://relay.example/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AMAES-Client-Version": "0.1.9",
    },
    body: JSON.stringify(body),
  });
  return worker.fetch(req, env, { corsHeaders });
}

// 1. Substring-similar valid answers must NOT be falsely rejected by isWrong
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };

  const substringCases = [
    { question: "Which scripting language runs in browsers?", answer: "JavaScript", wrongAnswers: ["Java"] },
    { question: "What is the identity element of multiplication?", answer: "1", wrongAnswers: ["10"] },
    { question: "Which PHP construct stores key-value pairs?", answer: "Array", wrongAnswers: ["ArrayList"] },
    { question: "Negation of True evaluates to?", answer: "Not True", wrongAnswers: ["True"] },
    { question: "Which language extends C with classes?", answer: "C++", wrongAnswers: ["C"] },
  ];

  for (let i = 0; i < substringCases.length; i++) {
    const tc = substringCases[i];
    const resp = await postSubmission(env, {
      subjectCode: "CS6204",
      source: "review_screen",
      evidenceType: "moodle_review",
      questions: [
        {
          question: tc.question,
          answer: tc.answer,
          wrongAnswers: tc.wrongAnswers,
          verified: true,
          source: "review_screen",
          evidenceType: "moodle_review",
        },
      ],
    });
    assert.equal(resp.status, 200, `Substring-similar case should succeed (${tc.answer} vs ${tc.wrongAnswers[0]})`);
    const data = await resp.json();
    assert.equal(data.success, true);
    assert.equal(data.count, 1);
  }
  assert.equal(insertedSubmissions.length, substringCases.length);
}

// 2. Comma-containing single-choice answers must NOT be split into parts
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };

  const resp = await postSubmission(env, {
    subjectCode: "GE6104",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [
      {
        question: "Is communication always bidirectional?",
        answer: "Yes, it is",
        isMultiChoice: false,
        wrongAnswers: ["Yes"],
        choices: ["Yes", "Yes, it is", "No", "Never"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(resp.status, 200, "Single-choice comma answer should not split and false-match distractor 'Yes'");
  const body = await resp.json();
  assert.equal(body.count, 1);
  assert.equal(insertedSubmissions.length, 1);
  assert.equal(insertedSubmissions[0].payload.questions[0].answer, "Yes, it is");
}

// 3. Multi-choice split contradiction must be rejected
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };

  const resp = await postSubmission(env, {
    subjectCode: "IT6203",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [
      {
        question: "Select all valid HTTP methods.",
        answer: "GET, POST",
        answers: ["GET", "POST"],
        isMultiChoice: true,
        wrongAnswers: ["POST"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(resp.status, 400, "Multi-choice answer containing a wrongAnswer component must be rejected");
  assert.equal(insertedSubmissions.length, 0);

  // Also test isMultiChoice: true WITHOUT answers array (exercises splitBalancedCommaList directly)
  const balancedReject = await postSubmission(env, {
    subjectCode: "IT6203",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [
      {
        question: "Select all matching sets.",
        answer: "Alpha (1, 2), Beta",
        isMultiChoice: true,
        wrongAnswers: ["Beta"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(balancedReject.status, 400, "isMultiChoice without answers array must split balanced commas and reject 'Beta'");
  assert.equal(insertedSubmissions.length, 0);

  const balancedAccept = await postSubmission(env, {
    subjectCode: "IT6203",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [
      {
        question: "Select all matching sets.",
        answer: "Alpha (1, 2), Beta",
        isMultiChoice: true,
        wrongAnswers: ["1", "Gamma"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(balancedAccept.status, 200, "Balanced parenthetical comma must not split '1' out of 'Alpha (1, 2)'");
  assert.equal(insertedSubmissions.length, 1);
}

// 4. True normalized contradictions (prefixes, punctuation, whitespace, object wrongAnswers) must be rejected
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };

  const contradictionCases = [
    { answer: "Java", wrongAnswers: ["Java"] },
    { answer: "a. Java", wrongAnswers: ["Java"] },
    { answer: "  Java.  ", wrongAnswers: ["b) java"] },
    { answer: "Data-Link Layer", wrongAnswers: [{ text: "Data\u2013Link Layer", norm: "datalinklayer" }] },
  ];

  for (const tc of contradictionCases) {
    const resp = await postSubmission(env, {
      subjectCode: "IT6221",
      source: "review_screen",
      evidenceType: "moodle_review",
      questions: [
        {
          question: "Contradiction check question",
          answer: tc.answer,
          wrongAnswers: tc.wrongAnswers,
          verified: true,
          source: "review_screen",
          evidenceType: "moodle_review",
        },
      ],
    });
    assert.equal(resp.status, 400, `True contradiction should be rejected (${tc.answer})`);
  }
  assert.equal(insertedSubmissions.length, 0);
}

// 5. contributionId replay deduplication (D1 idempotency across fresh DB wrappers + omitted meta.changes)
{
  const sharedSubmissions = [];
  const sharedDedupeIds = new Set();
  const { db: db1 } = createMockDb({ insertedSubmissions: sharedSubmissions, dedupeIds: sharedDedupeIds });

  const payload = {
    subjectCode: "PHYED6104",
    source: "review_screen",
    evidenceType: "moodle_review",
    contributionId: "review-3831-abc123",
    questions: [
      {
        question: "Which exercise improves aerobic endurance?",
        answer: "Jogging",
        wrongAnswers: ["Static stretching"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  };

  const first = await postSubmission({ DB: db1 }, payload);
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.success, true);
  assert.ok(!firstJson.duplicate);
  assert.equal(sharedSubmissions.length, 1);

  // Fresh DB wrapper backed by the same D1 dedupeIds store exercises SQL SELECT/INSERT OR IGNORE (not WeakMap)
  const { db: db2 } = createMockDb({ insertedSubmissions: sharedSubmissions, dedupeIds: sharedDedupeIds });
  const replay = await postSubmission({ DB: db2 }, payload);
  assert.equal(replay.status, 200);
  const replayJson = await replay.json();
  assert.equal(replayJson.success, true);
  assert.equal(replayJson.stored, "d1");
  assert.equal(replayJson.duplicate, true);
  assert.equal(replayJson.count, 1);
  assert.equal(replayJson.subjectCode, "PHYED6104");
  assert.equal(sharedSubmissions.length, 1, "Replayed contributionId across fresh DB wrapper must not insert duplicate D1 row");

  // Sub-test: fresh DB wrapper omitting meta.changes on run()
  const { db: dbOmitChanges } = createMockDb({
    insertedSubmissions: sharedSubmissions,
    dedupeIds: sharedDedupeIds,
    omitMetaChanges: true,
  });
  const replayOmitChanges = await postSubmission({ DB: dbOmitChanges }, payload);
  assert.equal(replayOmitChanges.status, 200);
  const replayOmitJson = await replayOmitChanges.json();
  assert.equal(replayOmitJson.duplicate, true, "D1 SELECT dedupe must work even when meta.changes is omitted");
  assert.equal(sharedSubmissions.length, 1);

  const distinct = await postSubmission({ DB: db2 }, {
    ...payload,
    contributionId: "review-3832-def456",
  });
  assert.equal(distinct.status, 200);
  const distinctJson = await distinct.json();
  assert.ok(!distinctJson.duplicate);
  assert.equal(sharedSubmissions.length, 2, "Distinct contributionId must insert normally");

  const withoutId = await postSubmission({ DB: db2 }, {
    subjectCode: "PHYED6104",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: payload.questions,
  });
  assert.equal(withoutId.status, 200);
  assert.equal(sharedSubmissions.length, 3, "Omitted contributionId must remain supported");
}

// 6. Existing review elimination-only invariant preserved
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };

  const elimResp = await postSubmission(env, {
    subjectCode: "ITE6200",
    source: "review_screen",
    evidenceType: "moodle_review_elimination",
    questions: [
      {
        question: "Elimination-only review question",
        answer: "",
        wrongAnswers: ["Incorrect option"],
        wrongAnswerEvidence: true,
        verified: false,
        source: "review_screen",
        evidenceType: "moodle_review_elimination",
      },
    ],
  });
  assert.equal(elimResp.status, 200);
  assert.equal(insertedSubmissions.length, 1);
}

// 7. Transient D1 failure on community_submissions INSERT must NOT poison contributionId dedupe
{
  const insertedSubmissions = [];
  const dedupeIds = new Set();
  let failNextSubmissionInsert = true;

  const transientDb = {
    prepare(sql) {
      const normalizedSql = String(sql || "").replace(/\s+/g, " ").trim();
      return {
        async run() {
          return { meta: { changes: 0 } };
        },
        bind(...params) {
          return {
            async first() {
              if (/FROM\s+community_submission_dedupe/i.test(normalizedSql)) {
                const cid = String(params[0] || "");
                return dedupeIds.has(cid) ? { contribution_id: cid } : null;
              }
              return null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              if (/INSERT\s+OR\s+IGNORE\s+INTO\s+community_submission_dedupe/i.test(normalizedSql)) {
                const cid = String(params[0] || "");
                const alreadyExists = dedupeIds.has(cid);
                if (!alreadyExists && cid) dedupeIds.add(cid);
                return { meta: { changes: alreadyExists ? 0 : 1 } };
              }
              if (/INSERT\s+INTO\s+community_submissions/i.test(normalizedSql)) {
                if (failNextSubmissionInsert) {
                  failNextSubmissionInsert = false;
                  throw new Error("Transient D1 write failure");
                }
                insertedSubmissions.push({
                  subjectCode: params[0],
                  payload: JSON.parse(params[4]),
                });
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
  };

  const payload = {
    subjectCode: "CS6204",
    source: "review_screen",
    evidenceType: "moodle_review",
    contributionId: "review-transient-retry-1",
    questions: [
      {
        question: "Transient retry regression question",
        answer: "ALU",
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  };

  const firstAttempt = await postSubmission({ DB: transientDb }, payload);
  assert.equal(firstAttempt.status, 500);
  assert.equal(insertedSubmissions.length, 0);

  const retryAttempt = await postSubmission({ DB: transientDb }, payload);
  assert.equal(retryAttempt.status, 200);
  const retryBody = await retryAttempt.json();
  assert.ok(!retryBody.duplicate, "Retry after 500 must not be falsely treated as duplicate");
  assert.equal(insertedSubmissions.length, 1, "Retry after transient D1 error must persist the submission");
}

// 8. 400 validation rejection with contributionId must NOT poison dedupe for a valid retry with the same contributionId
{
  const { db, insertedSubmissions } = createMockDb();
  const env = { DB: db };
  const sharedCid = "review-400-then-200";

  const invalidAttempt = await postSubmission(env, {
    subjectCode: "CS6204",
    source: "review_screen",
    evidenceType: "moodle_review",
    contributionId: sharedCid,
    questions: [
      {
        question: "Contradictory payload",
        answer: "Java",
        wrongAnswers: ["Java"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(invalidAttempt.status, 400);
  assert.equal(insertedSubmissions.length, 0);

  const validRetry = await postSubmission(env, {
    subjectCode: "CS6204",
    source: "review_screen",
    evidenceType: "moodle_review",
    contributionId: sharedCid,
    questions: [
      {
        question: "Valid retry payload",
        answer: "JavaScript",
        wrongAnswers: ["Java"],
        verified: true,
        source: "review_screen",
        evidenceType: "moodle_review",
      },
    ],
  });
  assert.equal(validRetry.status, 200);
  const retryBody = await validRetry.json();
  assert.ok(!retryBody.duplicate, "400 rejection must not poison dedupe for subsequent valid submission");
  assert.equal(insertedSubmissions.length, 1);
}

console.log("Post-finish relay validation and deduplication tests passed");
