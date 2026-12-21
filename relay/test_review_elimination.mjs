import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const githubRequests = [];
const workerSource = fs.readFileSync(fileURLToPath(new URL("./worker.js", import.meta.url)), "utf8")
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
  fetch: async (url, init = {}) => {
    githubRequests.push({ url: String(url), body: init.body || "" });
    if (String(url).endsWith("/labels")) return new Response("already exists", { status: 422 });
    if (String(url).endsWith("/issues")) return new Response(JSON.stringify({ number: 42 }), { status: 201 });
    throw new Error(`Unexpected fetch ${url}`);
  }
});
vm.runInContext(workerSource, context, { filename: "worker.js" });
const worker = context.worker;
const env = {
  GITHUB_BOT_TOKEN: "test-token",
  DB: {
    prepare(sql) {
      return {
        bind() {
          return {
            async first() {
              if (sql.includes("SELECT COUNT(*) AS report_count")) {
                return { report_count: 0, last_reported_at: null };
              }
              return null;
            },
            async run() {
              return { meta: { changes: 1 } };
            }
          };
        },
        async run() {
          return { meta: { changes: 1 } };
        }
      };
    }
  }
};
const corsHeaders = { "Access-Control-Allow-Origin": "*" };

function contribution(question, source = "review_screen") {
  return new Request("https://relay.example/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      subjectCode: "ITE6200",
      source,
      questions: [question]
    })
  });
}

const question = {
  question: "SSPR stands for",
  answer: "",
  choices: [],
  wrongAnswers: ["Self-service password reset"],
  wrongAnswerEvidence: true,
  verified: false,
  source: "review_screen",
  evidenceType: "moodle_review_elimination"
};

const insertedSubmissions = [];
env.DB = {
  prepare(sql) {
    return {
      bind(...params) {
        return {
          async first() { return null; },
          async all() { return { results: [] }; },
          async run() {
            if (sql.includes("INSERT INTO community_submissions")) {
              insertedSubmissions.push(JSON.parse(params[4]));
            }
            return { meta: { changes: 1 } };
          }
        };
      },
      async run() { return { meta: { changes: 1 } }; }
    };
  }
};

const invalid = await worker.fetch(contribution({
  ...question,
  evidenceType: "community_report"
}), env, { corsHeaders });
assert.equal(invalid.status, 400);
assert.equal(insertedSubmissions.length, 0, "Unproven answerless submissions must not reach D1");

const wrongSource = await worker.fetch(contribution(question, "background_harvester"), env, { corsHeaders });
assert.equal(wrongSource.status, 400);
assert.equal(insertedSubmissions.length, 0, "Only Moodle review submissions may share elimination-only evidence");

const accepted = await worker.fetch(contribution(question), env, { corsHeaders });
assert.equal(accepted.status, 200);
assert.equal(githubRequests.length, 0, "Relay must not call GitHub Issues API");
assert.equal(insertedSubmissions.length, 1, "Accepted submission must be stored in D1");
const submitted = insertedSubmissions[0];
assert.equal(submitted.questions[0].answer, "");
assert.deepEqual(submitted.questions[0].wrongAnswers, ["Self-service password reset"]);
assert.equal(submitted.questions[0].evidenceType, "moodle_review_elimination");
assert.equal(submitted.questions[0].verified, false, "Empty-answer submission must force verified: false");

// Prompt leaks, XSS, and >500-char strings in wrongAnswers/choices must be rejected/stripped
const longWrong = "x".repeat(501);
const onlyBadWrong = await worker.fetch(contribution({
  ...question,
  wrongAnswers: [
    "[Context: Course Code: ITE6200] Act as an expert academic assistant",
    "<script>alert(1)</script>",
    longWrong,
  ],
  verified: true,
}), env, { corsHeaders });
assert.equal(onlyBadWrong.status, 400, "Answerless submission with only invalid wrongAnswers must be rejected");

const mixedBadWrong = await worker.fetch(contribution({
  question: "What is 2+2?",
  answer: "4",
  verified: true,
  deduced: true,
  wrongAnswers: ["5", "<script>xss</script>", "[CONFIRMED WRONG ANSWERS]", longWrong],
  choices: ["4", "5", "javascript:alert(1)", "y".repeat(501)],
}), env, { corsHeaders });
assert.equal(mixedBadWrong.status, 200);
const mixedStored = insertedSubmissions[insertedSubmissions.length - 1];
assert.equal(mixedStored.questions[0].verified, false, "deduced: true must force verified: false");
assert.deepEqual(mixedStored.questions[0].wrongAnswers, ["5"]);
assert.deepEqual(mixedStored.questions[0].choices, ["4", "5"]);

// Empty-answer with verified: true sent by client must still store verified: false
const emptyAnswerTrueVerified = await worker.fetch(contribution({
  ...question,
  verified: true,
}), env, { corsHeaders });
assert.equal(emptyAnswerTrueVerified.status, 200);
assert.equal(
  insertedSubmissions[insertedSubmissions.length - 1].questions[0].verified,
  false,
  "Empty answer must force verified: false even when payload sets verified: true"
);

// GET /v1/recent: union wrongAnswers & choices across multiple review_screen submissions,
// track distinctContributors via SHA-256 contributorDigest, and gate cross-record cleanup on >= 2 contributors.
{
  const storedRows = [];
  let nextRowId = 1;
  const recentDb = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async first() { return null; },
            async all() {
              if (sql.includes("FROM community_submissions")) {
                const subject = params[0];
                const matching = storedRows
                  .filter((r) => r.subject_code === subject)
                  .sort((a, b) => b.id - a.id);
                return { results: matching };
              }
              return { results: [] };
            },
            async run() {
              if (sql.includes("INSERT INTO community_submissions")) {
                storedRows.push({
                  id: nextRowId++,
                  subject_code: params[0],
                  source: params[1],
                  evidence_type: params[2],
                  payload_json: params[4],
                  created_at: params[5],
                });
              }
              return { meta: { changes: 1 } };
            }
          };
        },
        async run() { return { meta: { changes: 1 } }; }
      };
    }
  };
  const recentEnv = { DB: recentDb };

  const postWithInstall = (body, installId) => worker.fetch(new Request("https://relay.example/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(installId ? { "X-AMAES-Installation": installId } : {}),
    },
    body: JSON.stringify(body),
  }), recentEnv, { corsHeaders });

  // Contributor A submits wrong choice "24" with choices ["24", "40"]
  await postWithInstall({
    subjectCode: "PHYED6200",
    source: "review_screen",
    evidenceType: "moodle_review_elimination",
    questions: [{
      question: "The team must make a point within ___ seconds",
      answer: "",
      choices: ["24", "40"],
      wrongAnswers: ["24"],
      wrongAnswerEvidence: true,
      verified: false,
      source: "review_screen",
      evidenceType: "moodle_review_elimination",
    }],
  }, "install-user-alpha-001");

  // Contributor B submits wrong choice "40" with choices ["15", "20", "40"]
  await postWithInstall({
    subjectCode: "PHYED6200",
    source: "review_screen",
    evidenceType: "moodle_review_elimination",
    questions: [{
      question: "The team must make a point within ___ seconds",
      answer: "",
      choices: ["15", "20", "40"],
      wrongAnswers: ["40"],
      wrongAnswerEvidence: true,
      verified: false,
      source: "review_screen",
      evidenceType: "moodle_review_elimination",
    }],
  }, "install-user-beta-002");

  // Verify contributorDigest stored without raw install ID
  const parsedRow0 = JSON.parse(storedRows[0].payload_json);
  assert.ok(parsedRow0.contributorDigest && /^[0-9a-f]{16}$/.test(parsedRow0.contributorDigest));
  assert.ok(!storedRows[0].payload_json.includes("install-user-alpha-001"));

  // Single-contributor verified recovery for "24" must NOT strip "24" from older unanswered row
  await postWithInstall({
    subjectCode: "PHYED6200",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [{
      question: "The team must make a point within ___ seconds",
      answer: "24",
      choices: ["24", "40", "20", "15"],
      wrongAnswers: [],
      verified: true,
      source: "review_screen",
      evidenceType: "moodle_review",
    }],
  }, "install-user-gamma-003");

  const recentResp1 = await worker.fetch(
    new Request("https://relay.example/v1/recent?subjectCode=PHYED6200"),
    recentEnv,
    { corsHeaders }
  );
  assert.equal(recentResp1.status, 200);
  const recentData1 = await recentResp1.json();
  const unanswered1 = recentData1.questions.find((q) => q.answer === "");
  const verified1 = recentData1.questions.find((q) => q.answer === "24");
  assert.ok(unanswered1);
  assert.ok(verified1);
  assert.deepEqual(unanswered1.wrongAnswers.sort(), ["24", "40"]);
  assert.deepEqual(unanswered1.choices.sort(), ["15", "20", "24", "40"]);
  assert.equal(unanswered1.distinctContributors, 2);
  assert.equal(verified1.distinctContributors, 1);

  // Duplicate submission from same contributor gamma must keep distinctContributors === 1
  await postWithInstall({
    subjectCode: "PHYED6200",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [{
      question: "The team must make a point within ___ seconds",
      answer: "24",
      verified: true,
      source: "review_screen",
      evidenceType: "moodle_review",
    }],
  }, "install-user-gamma-003");

  const recentRespDup = await worker.fetch(
    new Request("https://relay.example/v1/recent?subjectCode=PHYED6200"),
    recentEnv,
    { corsHeaders }
  );
  const recentDataDup = await recentRespDup.json();
  assert.equal(recentDataDup.questions.find((q) => q.answer === "24").distinctContributors, 1);
  assert.deepEqual(recentDataDup.questions.find((q) => q.answer === "").wrongAnswers.sort(), ["24", "40"]);

  // Second distinct contributor delta confirms "24" -> cross-record cleanup strips "24" from unanswered row
  await postWithInstall({
    subjectCode: "PHYED6200",
    source: "review_screen",
    evidenceType: "moodle_review",
    questions: [{
      question: "The team must make a point within ___ seconds",
      answer: "24",
      verified: true,
      source: "review_screen",
      evidenceType: "moodle_review",
    }],
  }, "install-user-delta-004");

  const recentResp2 = await worker.fetch(
    new Request("https://relay.example/v1/recent?subjectCode=PHYED6200"),
    recentEnv,
    { corsHeaders }
  );
  const recentData2 = await recentResp2.json();
  const unanswered2 = recentData2.questions.find((q) => q.answer === "");
  const verified2 = recentData2.questions.find((q) => q.answer === "24");
  assert.equal(verified2.distinctContributors, 2);
  assert.deepEqual(unanswered2.wrongAnswers, ["40"], "2-contributor moodle_review recovery must strip recovered answer from older unanswered wrongAnswers");
}

console.log("Review-confirmed elimination sharing relay invariants passed");
