import assert from "node:assert/strict";
import worker from "./worker.js";

function createCommunityMockDb() {
  const comments = new Map();
  const commentVotes = new Set();
  const requests = new Map();
  const requestVotes = new Set();
  const flags = new Set();
  const submissions = new Map();
  const submissionFiles = [];

  return {
    comments,
    commentVotes,
    requests,
    requestVotes,
    flags,
    submissions,
    submissionFiles,
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      return {
        bind(...args) {
          return {
            async first() {
              if (normalized.startsWith("SELECT guest_nickname FROM community_comments WHERE guest_hash = ?")) {
                const rows = Array.from(comments.values())
                  .filter((c) => c.guest_hash === args[0])
                  .sort((a, b) => a.created_at.localeCompare(b.created_at));
                return rows[0] ? { guest_nickname: rows[0].guest_nickname } : null;
              }
              if (normalized.startsWith("SELECT guest_nickname FROM course_requests WHERE guest_hash = ?")) {
                const rows = Array.from(requests.values())
                  .filter((r) => r.guest_hash === args[0])
                  .sort((a, b) => a.created_at.localeCompare(b.created_at));
                return rows[0] ? { guest_nickname: rows[0].guest_nickname } : null;
              }
              if (normalized.startsWith("SELECT guest_nickname FROM portal_answer_submissions WHERE guest_hash = ?")) {
                const rows = Array.from(submissions.values())
                  .filter((s) => s.guest_hash === args[0])
                  .sort((a, b) => a.created_at.localeCompare(b.created_at));
                return rows[0] ? { guest_nickname: rows[0].guest_nickname } : null;
              }
              if (normalized.startsWith("SELECT id, subject_code, subject_title, level, format, parsed_qa_json")) {
                return submissions.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, subject_code, root_id, depth, status FROM community_comments WHERE id = ?")) {
                return comments.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, guest_hash, status FROM community_comments WHERE id = ?")) {
                return comments.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, status, upvotes FROM community_comments WHERE id = ?")) {
                return comments.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT upvotes FROM community_comments WHERE id = ?")) {
                const c = comments.get(args[0]);
                return c ? { upvotes: c.upvotes } : null;
              }
              if (normalized.startsWith("SELECT comment_id FROM community_comment_votes WHERE comment_id = ? AND voter_hash = ?")) {
                return commentVotes.has(`${args[0]}::${args[1]}`) ? { comment_id: args[0] } : null;
              }
              if (normalized.startsWith("SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at FROM course_requests WHERE subject_code = ?")) {
                for (const r of requests.values()) {
                  if (r.subject_code === args[0] && (r.status === "open" || r.status === "fulfilled")) return r;
                }
                return null;
              }
              if (normalized.startsWith("SELECT id, status, upvotes FROM course_requests WHERE id = ?")) {
                return requests.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT upvotes FROM course_requests WHERE id = ?")) {
                const r = requests.get(args[0]);
                return r ? { upvotes: r.upvotes } : null;
              }
              if (normalized.startsWith("SELECT request_id FROM course_request_votes WHERE request_id = ? AND voter_hash = ?")) {
                return requestVotes.has(`${args[0]}::${args[1]}`) ? { request_id: args[0] } : null;
              }
              if (normalized.startsWith("SELECT id, status, flag_count FROM community_comments WHERE id = ?")) {
                return comments.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, status, flag_count FROM course_requests WHERE id = ?")) {
                return requests.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT (SELECT COUNT(*) FROM community_comments WHERE status = 'active')")) {
                let total_comments = 0;
                const activeSubjs = new Set();
                for (const c of comments.values()) {
                  if (c.status === "active") { total_comments += 1; activeSubjs.add(c.subject_code); }
                }
                let open_requests = 0;
                for (const r of requests.values()) {
                  if (r.status === "open") open_requests += 1;
                }
                return { total_comments, active_subjects: activeSubjs.size, open_requests };
              }
              throw new Error(`Unexpected first() SQL: ${normalized}`);
            },
            async all() {
              if (normalized.includes("FROM community_comments WHERE subject_code = ?")) {
                const [subjectCode, limit] = args;
                const rows = Array.from(comments.values())
                  .filter((c) => c.subject_code === subjectCode)
                  .sort((a, b) => a.created_at.localeCompare(b.created_at))
                  .slice(0, limit);
                return { results: rows };
              }
              if (normalized.includes("FROM community_comment_votes v")) {
                const [subjectCode, voterHash] = args;
                const out = [];
                for (const k of commentVotes) {
                  const [cid, vh] = k.split("::");
                  const c = comments.get(cid);
                  if (c && c.subject_code === subjectCode && vh === voterHash) {
                    out.push({ comment_id: cid });
                  }
                }
                return { results: out };
              }
              if (normalized.includes("FROM course_requests WHERE status IN ('open', 'fulfilled')")) {
                const [limit] = args;
                const rows = Array.from(requests.values())
                  .filter((r) => r.status === "open" || r.status === "fulfilled")
                  .sort((a, b) => b.upvotes - a.upvotes || b.created_at.localeCompare(a.created_at))
                  .slice(0, limit);
                return { results: rows };
              }
              if (normalized.startsWith("SELECT request_id FROM course_request_votes WHERE voter_hash = ?")) {
                const [voterHash] = args;
                const out = [];
                for (const k of requestVotes) {
                  const [rid, vh] = k.split("::");
                  if (vh === voterHash) out.push({ request_id: rid });
                }
                return { results: out };
              }
              if (normalized.startsWith("SELECT id, subject_code, parent_id, body, guest_nickname, upvotes, flag_count, status, created_at FROM community_comments ORDER BY created_at DESC LIMIT ?")) {
                return { results: Array.from(comments.values()).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, args[0]) };
              }
              if (normalized.startsWith("SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, flag_count, status, created_at FROM course_requests ORDER BY created_at DESC LIMIT ?")) {
                return { results: Array.from(requests.values()).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, args[0]) };
              }
              if (normalized.startsWith("SELECT id, subject_code, subject_title, level, format, notes, question_count") && normalized.includes("WHERE status = ?")) {
                return {
                  results: Array.from(submissions.values())
                    .filter((s) => s.status === args[0])
                    .sort((a, b) => b.created_at.localeCompare(a.created_at))
                    .slice(0, args[1])
                };
              }
              if (normalized.startsWith("SELECT id, subject_code, subject_title, level, format, notes, question_count")) {
                return {
                  results: Array.from(submissions.values())
                    .sort((a, b) => b.created_at.localeCompare(a.created_at))
                    .slice(0, args[0])
                };
              }
              if (normalized.startsWith("SELECT id, file_name, mime_type, size_bytes, total_chunks, created_at FROM portal_submission_files WHERE submission_id = ?")) {
                return {
                  results: submissionFiles.filter((f) => f.submission_id === args[0] && f.chunk_index === 0)
                };
              }
              if (normalized.startsWith("SELECT id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64 FROM portal_submission_files WHERE submission_id = ? AND id = ?")) {
                return {
                  results: submissionFiles
                    .filter((f) => f.submission_id === args[0] && f.id === args[1])
                    .sort((a, b) => a.chunk_index - b.chunk_index)
                };
              }
              throw new Error(`Unexpected all() SQL: ${normalized}`);
            },
            async run() {
              if (normalized.startsWith("INSERT INTO community_comments") && normalized.includes("'maintainer_official'")) {
                const [id, subject_code, parent_id, root_id, depth, body, created_at, updated_at] = args;
                comments.set(id, {
                  id, subject_code, parent_id, root_id, depth, body,
                  guest_hash: "maintainer_official",
                  guest_nickname: "AMAES Maintainer",
                  user_id: "maintainer_official",
                  upvotes: 1, flag_count: 0, status: "active", created_at, updated_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO community_comments")) {
                const [id, subject_code, parent_id, root_id, depth, body, guest_hash, guest_nickname, created_at, updated_at] = args;
                comments.set(id, {
                  id, subject_code, parent_id, root_id, depth, body, guest_hash, guest_nickname,
                  user_id: null, upvotes: 0, flag_count: 0, status: "active", created_at, updated_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET status = 'deleted'")) {
                const [updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.status = "deleted";
                c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT OR IGNORE INTO community_comment_votes")) {
                const key = `${args[0]}::${args[1]}`;
                if (commentVotes.has(key)) return { meta: { changes: 0 } };
                commentVotes.add(key);
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("DELETE FROM community_comment_votes")) {
                const key = `${args[0]}::${args[1]}`;
                const existed = commentVotes.delete(key);
                return { meta: { changes: existed ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET upvotes = upvotes + 1")) {
                const c = comments.get(args[1]);
                if (c) c.upvotes += 1;
                return { meta: { changes: c ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET upvotes = MAX(0, upvotes - 1)")) {
                const c = comments.get(args[1]);
                if (c) c.upvotes = Math.max(0, c.upvotes - 1);
                return { meta: { changes: c ? 1 : 0 } };
              }
              if (normalized.startsWith("INSERT INTO course_requests")) {
                const [id, subject_code, subject_title, note, guest_hash, guest_nickname, created_at, updated_at] = args;
                requests.set(id, {
                  id, subject_code, subject_title, note, guest_hash, guest_nickname,
                  user_id: null, upvotes: 1, flag_count: 0, status: "open", created_at, updated_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT OR IGNORE INTO course_request_votes")) {
                const key = `${args[0]}::${args[1]}`;
                if (requestVotes.has(key)) return { meta: { changes: 0 } };
                requestVotes.add(key);
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("DELETE FROM course_request_votes")) {
                const key = `${args[0]}::${args[1]}`;
                const existed = requestVotes.delete(key);
                return { meta: { changes: existed ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET upvotes = upvotes + 1")) {
                const r = requests.get(args[1]);
                if (r) r.upvotes += 1;
                return { meta: { changes: r ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET upvotes = MAX(0, upvotes - 1)")) {
                const r = requests.get(args[1]);
                if (r) r.upvotes = Math.max(0, r.upvotes - 1);
                return { meta: { changes: r ? 1 : 0 } };
              }
              if (normalized.startsWith("INSERT OR IGNORE INTO community_flags")) {
                const key = `${args[0]}::${args[1]}::${args[2]}`;
                if (flags.has(key)) return { meta: { changes: 0 } };
                flags.add(key);
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET flag_count = ?, status = 'hidden'")) {
                const [count, updated_at, id] = args;
                const c = comments.get(id);
                if (c) { c.flag_count = count; c.status = "hidden"; c.updated_at = updated_at; }
                return { meta: { changes: c ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET flag_count = ?, updated_at = ?")) {
                const [count, updated_at, id] = args;
                const c = comments.get(id);
                if (c) { c.flag_count = count; c.updated_at = updated_at; }
                return { meta: { changes: c ? 1 : 0 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET status = ?, updated_at = ? WHERE id = ?")) {
                const [status, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.status = status;
                c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET status = ?, updated_at = ? WHERE id = ?")) {
                const [status, updated_at, id] = args;
                const r = requests.get(id);
                if (!r) return { meta: { changes: 0 } };
                r.status = status;
                r.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO portal_answer_submissions")) {
                const [id, subject_code, subject_title, level, format, parsed_qa_json, raw_text, notes, question_count, attachment_count, attachment_bytes, guest_hash, guest_nickname, created_at] = args;
                submissions.set(id, {
                  id, subject_code, subject_title, level, format, parsed_qa_json, raw_text, notes,
                  question_count, attachment_count, attachment_bytes, guest_hash, guest_nickname,
                  status: "pending", review_note: "", created_at, reviewed_at: null
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO portal_submission_files")) {
                const [id, submission_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at] = args;
                submissionFiles.push({
                  id, submission_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("DELETE FROM portal_submission_files WHERE submission_id = ?")) {
                const before = submissionFiles.length;
                for (let i = submissionFiles.length - 1; i >= 0; i -= 1) {
                  if (submissionFiles[i].submission_id === args[0]) submissionFiles.splice(i, 1);
                }
                return { meta: { changes: before - submissionFiles.length } };
              }
              if (normalized.startsWith("UPDATE portal_answer_submissions SET status = ?, review_note = ?, reviewed_at = ?, attachment_bytes = 0 WHERE id = ?")) {
                const [status, review_note, reviewed_at, id] = args;
                const s = submissions.get(id);
                if (!s) return { meta: { changes: 0 } };
                s.status = status; s.review_note = review_note; s.reviewed_at = reviewed_at; s.attachment_bytes = 0;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE portal_answer_submissions SET status = ?, review_note = ?, reviewed_at = ? WHERE id = ?")) {
                const [status, review_note, reviewed_at, id] = args;
                const s = submissions.get(id);
                if (!s) return { meta: { changes: 0 } };
                s.status = status; s.review_note = review_note; s.reviewed_at = reviewed_at;
                return { meta: { changes: 1 } };
              }
              throw new Error(`Unexpected run() SQL: ${normalized}`);
            }
          };
        },
        async first() {
          if (normalized.startsWith("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM portal_submission_files")) {
            let total = 0;
            for (const f of submissionFiles) {
              if (f.chunk_index === 0) total += f.size_bytes;
            }
            return { total_bytes: total };
          }
          if (normalized.startsWith("SELECT (SELECT COUNT(*) FROM community_comments WHERE status = 'active')")) {
            let total_comments = 0;
            const activeSubjs = new Set();
            for (const c of comments.values()) {
              if (c.status === "active") { total_comments += 1; activeSubjs.add(c.subject_code); }
            }
            let open_requests = 0;
            for (const r of requests.values()) {
              if (r.status === "open") open_requests += 1;
            }
            return { total_comments, active_subjects: activeSubjs.size, open_requests };
          }
          throw new Error(`Unexpected unbound first() SQL: ${normalized}`);
        },
        async all() {
          if (normalized.includes("GROUP BY subject_code")) {
            const counts = new Map();
            const excludeForum = normalized.includes("NOT IN ('GENERAL', 'TOOLKIT', 'SHS')");
            for (const c of comments.values()) {
              if (c.status !== "active") continue;
              if (excludeForum && (c.subject_code === "GENERAL" || c.subject_code === "TOOLKIT" || c.subject_code === "SHS")) continue;
              const prev = counts.get(c.subject_code) || { subject_code: c.subject_code, comment_count: 0, last_activity_at: "" };
              prev.comment_count += 1;
              if (c.created_at > prev.last_activity_at) prev.last_activity_at = c.created_at;
              counts.set(c.subject_code, prev);
            }
            return { results: Array.from(counts.values()) };
          }
          if (normalized.startsWith("SELECT id, subject_code, parent_id, body, guest_hash, guest_nickname, user_id, upvotes, created_at FROM community_comments WHERE status = 'active'")) {
            return { results: Array.from(comments.values()).filter((c) => c.status === "active") };
          }
          if (normalized.startsWith("SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at FROM course_requests WHERE status = 'open'")) {
            return { results: Array.from(requests.values()).filter((r) => r.status === "open") };
          }
          if (normalized.includes("FROM community_comments WHERE flag_count > 0")) {
            return { results: Array.from(comments.values()).filter((c) => c.flag_count > 0 || c.status === "hidden") };
          }
          if (normalized.includes("FROM course_requests WHERE flag_count > 0")) {
            return { results: Array.from(requests.values()).filter((r) => r.flag_count > 0 || r.status === "hidden") };
          }
          throw new Error(`Unexpected unbound all() SQL: ${normalized}`);
        }
      };
    }
  };
}

const ORIGIN = "https://study-tool-amaes.pages.dev";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";

function makeReq(path, { method = "GET", body, sessionToken, ip = "203.0.113.10", origin = ORIGIN, authHeader } = {}) {
  const headers = { "User-Agent": UA, "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  if (sessionToken) headers["X-AMAES-Guest-Session"] = sessionToken;
  if (authHeader) headers.Authorization = authHeader;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://relay.example${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

async function runTests() {
  const db = createCommunityMockDb();
  const env = {
    DB: db,
    TURNSTILE_SITE_KEY: "0x4AAAAAAG58psp-37RA4wRk",
    TURNSTILE_SECRET_KEY: "test-turnstile-secret",
    ADMIN_KEY: "test-admin-secret",
    COMMUNITY_MOD_KEY: "test-community-mod-secret",
    EXPORT_SECRET: "test-export-secret"
  };

  // Mock global fetch for Turnstile siteverify
  const origFetch = globalThis.fetch;
  let turnstileResult = { success: true, hostname: "study-tool-amaes.pages.dev" };
  globalThis.fetch = async (url) => {
    assert.ok(String(url).includes("turnstile/v0/siteverify"));
    return new Response(JSON.stringify(turnstileResult), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    // 1. CORS OPTIONS preflight for community paths
    const optRes = await worker.fetch(makeReq("/v1/comments", { method: "OPTIONS" }), env);
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), ORIGIN);
    assert.ok(optRes.headers.get("Access-Control-Allow-Methods").includes("DELETE"));

    // 2. Guest verify fails on bad origin, bot, or failed Turnstile
    const badOrigin = await worker.fetch(
      makeReq("/v1/guest/verify", { method: "POST", origin: "https://evil.example", body: { turnstileToken: "token-1234567890" } }),
      env
    );
    assert.equal(badOrigin.status, 403);

    turnstileResult = { success: false };
    const failedTs = await worker.fetch(
      makeReq("/v1/guest/verify", { method: "POST", body: { turnstileToken: "token-1234567890" } }),
      env
    );
    assert.equal(failedTs.status, 403);

    turnstileResult = { success: true, hostname: "wrong-host.example" };
    const wrongHostTs = await worker.fetch(
      makeReq("/v1/guest/verify", { method: "POST", body: { turnstileToken: "token-1234567890" } }),
      env
    );
    assert.equal(wrongHostTs.status, 403);

    // 3. Valid Guest Check-In issues signed 24h session & clean nickname
    turnstileResult = { success: true, hostname: "study-tool-amaes.pages.dev" };
    const verify1 = await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.11",
        body: { turnstileToken: "valid-token-123456", guestToken: "guest-uuid-aaa-111111", preferredNickname: "CalmOwl-4821" }
      }),
      env
    );
    assert.equal(verify1.status, 200);
    const g1 = await verify1.json();
    assert.equal(g1.nickname, "CalmOwl-4821");
    assert.equal(g1.locked, false);
    assert.ok(g1.sessionToken.includes("."));

    // 3b. Before posting, guest can reroll handle infinitely
    const reroll1Res = await worker.fetch(
      makeReq("/v1/guest/reroll", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: { preferredNickname: "BrightLynx-8101" }
      }),
      env
    );
    assert.equal(reroll1Res.status, 200);
    const reroll1 = await reroll1Res.json();
    assert.equal(reroll1.nickname, "BrightLynx-8101");
    assert.equal(reroll1.locked, false);

    const reroll2Res = await worker.fetch(
      makeReq("/v1/guest/reroll", {
        method: "POST",
        sessionToken: reroll1.sessionToken,
        body: { preferredNickname: "CalmOwl-4821" }
      }),
      env
    );
    assert.equal(reroll2Res.status, 200);
    const reroll2 = await reroll2Res.json();
    assert.equal(reroll2.nickname, "CalmOwl-4821");
    assert.equal(reroll2.locked, false);
    g1.sessionToken = reroll2.sessionToken;

    // Custom/arbitrary nickname is rejected and replaced with clean server-generated handle
    const verify2 = await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.12",
        body: { turnstileToken: "valid-token-223456", guestToken: "guest-uuid-bbb-222222", preferredNickname: "AdminOfficial" }
      }),
      env
    );
    const g2 = await verify2.json();
    assert.notEqual(g2.nickname, "AdminOfficial");
    assert.match(g2.nickname, /^[A-Z][a-z]+[A-Z][a-z]+-\d{4}$/);

    const verify3 = await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.13",
        body: { turnstileToken: "valid-token-323456", guestToken: "guest-uuid-ccc-333333" }
      }),
      env
    );
    const g3 = await verify3.json();

    // 4. Tampered session token rejected
    const tamperedRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        sessionToken: `${g1.sessionToken}tampered`,
        body: { subjectCode: "CS6301", body: "This should be rejected" }
      }),
      env
    );
    assert.equal(tamperedRes.status, 401);

    // 5. Security/content filters reject HTML, external links, banned brand terms, and honeypot
    for (const badBody of [
      "<b>bold</b> injection attempt",
      "Check out https://spam.example/free for keys",
      "Look at amauoed for more answers",
      "hi"
    ]) {
      const badRes = await worker.fetch(
        makeReq("/v1/comments", {
          method: "POST",
          sessionToken: g1.sessionToken,
          body: { subjectCode: "CS6301", body: badBody }
        }),
        env
      );
      assert.equal(badRes.status, 400, `Expected 400 for body: ${badBody}`);
    }
    const honeyRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: { subjectCode: "CS6301", body: "Legit study note here", website: "http://bot.example" }
      }),
      env
    );
    assert.equal(honeyRes.status, 400);

    // 6. Create root comment + nested reply + upvote toggle + tombstone preservation on parent delete
    const c1Res = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: { subjectCode: "CS6301", body: "Midterm quiz focuses heavily on Karnaugh maps and flip-flops." }
      }),
      env
    );
    assert.equal(c1Res.status, 201);
    const c1Body = await c1Res.json();
    const c1 = c1Body.comment;
    assert.equal(c1.depth, 0);
    assert.equal(c1.parentId, null);
    assert.equal(c1Body.guestSession.locked, true);
    assert.equal(c1Body.guestSession.nickname, "CalmOwl-4821");

    // 6b. Once g1 has posted, reroll is rejected (409) and re-verifying with same guestToken restores locked handle
    const lockedRerollRes = await worker.fetch(
      makeReq("/v1/guest/reroll", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: { preferredNickname: "SwiftFox-9999" }
      }),
      env
    );
    assert.equal(lockedRerollRes.status, 409);
    const lockedReroll = await lockedRerollRes.json();
    assert.equal(lockedReroll.locked, true);
    assert.equal(lockedReroll.nickname, "CalmOwl-4821");

    const reverify1 = await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.14",
        body: { turnstileToken: "valid-token-423456", guestToken: "guest-uuid-aaa-111111", preferredNickname: "SwiftFox-9999" }
      }),
      env
    );
    assert.equal(reverify1.status, 200);
    const g1Again = await reverify1.json();
    assert.equal(g1Again.locked, true);
    assert.equal(g1Again.nickname, "CalmOwl-4821");
    g1.sessionToken = g1Again.sessionToken;

    const c2Res = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        sessionToken: g2.sessionToken,
        body: { subjectCode: "CS6301", parentId: c1.id, body: "Thanks! Also review two's complement arithmetic." }
      }),
      env
    );
    assert.equal(c2Res.status, 201);
    const c2 = (await c2Res.json()).comment;
    assert.equal(c2.depth, 1);
    assert.equal(c2.parentId, c1.id);
    assert.equal(c2.rootId, c1.id);

    // Upvote + toggle off + upvote again
    const v1 = await (await worker.fetch(makeReq(`/v1/comments/${c2.id}/vote`, { method: "POST", sessionToken: g1.sessionToken }), env)).json();
    assert.equal(v1.voted, true);
    assert.equal(v1.upvotes, 1);
    const v2 = await (await worker.fetch(makeReq(`/v1/comments/${c2.id}/vote`, { method: "POST", sessionToken: g1.sessionToken }), env)).json();
    assert.equal(v2.voted, false);
    assert.equal(v2.upvotes, 0);
    const v3 = await (await worker.fetch(makeReq(`/v1/comments/${c2.id}/vote`, { method: "POST", sessionToken: g1.sessionToken }), env)).json();
    assert.equal(v3.voted, true);
    assert.equal(v3.upvotes, 1);

    // Non-owner cannot delete c1
    const nonOwnerDel = await worker.fetch(makeReq(`/v1/comments/${c1.id}`, { method: "DELETE", sessionToken: g2.sessionToken }), env);
    assert.equal(nonOwnerDel.status, 403);

    // Owner deletes c1 -> because c2 is active child, GET returns c1 as removed tombstone preserving tree
    const ownerDel = await worker.fetch(makeReq(`/v1/comments/${c1.id}`, { method: "DELETE", sessionToken: g1.sessionToken }), env);
    assert.equal(ownerDel.status, 200);

    const listAfterDel = await (await worker.fetch(makeReq("/v1/comments?subject=CS6301", { sessionToken: g1.sessionToken }), env)).json();
    assert.equal(listAfterDel.total, 1); // only 1 active comment
    assert.equal(listAfterDel.comments.length, 2); // tombstone parent + active reply
    assert.equal(listAfterDel.comments[0].removed, true);
    assert.equal(listAfterDel.comments[0].body, "[comment removed]");
    assert.equal(listAfterDel.comments[1].id, c2.id);
    assert.equal(listAfterDel.comments[1].votedByMe, true);

    // 7. Flag-to-hide at 3 distinct reporters
    const f1 = await (await worker.fetch(makeReq("/v1/community/flag", { method: "POST", sessionToken: g1.sessionToken, body: { targetType: "comment", targetId: c2.id } }), env)).json();
    assert.equal(f1.hidden, false);
    const f1Dup = await (await worker.fetch(makeReq("/v1/community/flag", { method: "POST", sessionToken: g1.sessionToken, body: { targetType: "comment", targetId: c2.id } }), env)).json();
    assert.equal(f1Dup.hidden, false);
    const f2 = await (await worker.fetch(makeReq("/v1/community/flag", { method: "POST", sessionToken: g2.sessionToken, body: { targetType: "comment", targetId: c2.id } }), env)).json();
    assert.equal(f2.hidden, false);
    const f3 = await (await worker.fetch(makeReq("/v1/community/flag", { method: "POST", sessionToken: g3.sessionToken, body: { targetType: "comment", targetId: c2.id } }), env)).json();
    assert.equal(f3.hidden, true);

    // Once c2 is also hidden, neither c1 nor c2 has active subtree -> list is empty
    const listAfterHide = await (await worker.fetch(makeReq("/v1/comments?subject=CS6301"), env)).json();
    assert.equal(listAfterHide.comments.length, 0);

    // 8. Admin flagged list + restore
    const unauthAdmin = await worker.fetch(makeReq("/admin/community/flagged"), env);
    assert.equal(unauthAdmin.status, 401);
    const flaggedList = await (await worker.fetch(makeReq("/admin/community/flagged", { authHeader: "Bearer test-admin-secret" }), env)).json();
    assert.equal(flaggedList.comments.length, 1);

    const restoreRes = await worker.fetch(
      makeReq("/admin/community/moderate", {
        method: "POST",
        authHeader: "Bearer test-admin-secret",
        body: { targetType: "comment", targetId: c2.id, action: "restore" }
      }),
      env
    );
    assert.equal(restoreRes.status, 200);

    // 9. Course Requests: create, smart duplicate merge + upvote, and vote toggle
    const r1Res = await worker.fetch(
      makeReq("/v1/requests", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: { subjectCode: "IT6399", subjectTitle: "Capstone Project 2", note: "Need prelim and midterm quiz bank" }
      }),
      env
    );
    assert.equal(r1Res.status, 201);
    const r1Body = await r1Res.json();
    assert.equal(r1Body.merged, false);
    assert.equal(r1Body.request.upvotes, 1);

    // Duplicate request from g2 merges into an upvote on existing IT6399 request
    const r2Res = await worker.fetch(
      makeReq("/v1/requests", {
        method: "POST",
        sessionToken: g2.sessionToken,
        body: { subjectCode: "it-6399", subjectTitle: "Capstone 2", note: "Me too" }
      }),
      env
    );
    assert.equal(r2Res.status, 200);
    const r2Body = await r2Res.json();
    assert.equal(r2Body.merged, true);
    assert.equal(r2Body.request.id, r1Body.request.id);
    assert.equal(r2Body.request.upvotes, 2);

    // Vote toggle on request
    const rvOff = await (await worker.fetch(makeReq(`/v1/requests/${r1Body.request.id}/vote`, { method: "POST", sessionToken: g2.sessionToken }), env)).json();
    assert.equal(rvOff.voted, false);
    assert.equal(rvOff.upvotes, 1);

    const reqList = await (await worker.fetch(makeReq("/v1/requests?sort=top", { sessionToken: g1.sessionToken }), env)).json();
    assert.equal(reqList.requests.length, 1);
    assert.equal(reqList.requests[0].subjectCode, "IT6399");
    assert.equal(reqList.requests[0].votedByMe, true);

    // 10. Public summary + admin recent endpoints
    const summaryRes = await worker.fetch(makeReq("/v1/community/summary"), env);
    assert.equal(summaryRes.status, 200);
    const summary = await summaryRes.json();
    assert.equal(summary.counts.totalComments, 1);
    assert.equal(summary.counts.openRequests, 1);
    assert.equal(summary.mostActiveSubjects[0].subjectCode, "CS6301");
    assert.equal(summary.topRequests[0].subjectCode, "IT6399");

    const adminRecentUnauth = await worker.fetch(makeReq("/admin/community/recent"), env);
    assert.equal(adminRecentUnauth.status, 401);
    const adminRecent = await (await worker.fetch(makeReq("/admin/community/recent", { authHeader: "Bearer test-admin-secret" }), env)).json();
    assert.ok(adminRecent.comments.length >= 1);
    assert.equal(adminRecent.requests.length, 1);

    // Scoped COMMUNITY_MOD_KEY works for community moderation but is rejected on general admin endpoints
    const modRecent = await worker.fetch(makeReq("/admin/community/recent", { authHeader: "Bearer test-community-mod-secret" }), env);
    assert.equal(modRecent.status, 200);
    const modConfigBlocked = await worker.fetch(
      makeReq("/admin/config", { method: "POST", authHeader: "Bearer test-community-mod-secret", body: { killSwitch: true } }),
      env
    );
    assert.equal(modConfigBlocked.status, 401);

    // Failed auth attempts on /admin/community/* are rate-limited after 10 failures per IP
    const attackerIp = "198.51.100.77";
    for (let i = 0; i < 10; i += 1) {
      const failRes = await worker.fetch(
        makeReq("/admin/community/flagged", { ip: attackerIp, authHeader: "Bearer wrong-key" }),
        env
      );
      assert.equal(failRes.status, 401);
    }
    const blockedRes = await worker.fetch(
      makeReq("/admin/community/flagged", { ip: attackerIp, authHeader: "Bearer test-community-mod-secret" }),
      env
    );
    assert.equal(blockedRes.status, 429);
    assert.ok(Number(blockedRes.headers.get("Retry-After")) >= 1);

    // 11. Portal Answer Submissions (Ctrl+S parsed HTML + magic-byte validated PDF/WebP + Inbox Zero purge)
    // Reject spoofed file bytes (fake PDF header)
    const fakePdfB64 = Buffer.from("<html><script>alert(1)</script></html>").toString("base64");
    const spoofRes = await worker.fetch(
      makeReq("/v1/submissions", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: {
          subjectCode: "SHS1105",
          subjectTitle: "General Mathematics",
          level: "shs11",
          attachments: [{ fileName: "fake.pdf", mimeType: "application/pdf", dataBase64: fakePdfB64 }]
        }
      }),
      env
    );
    assert.equal(spoofRes.status, 400);

    // Valid submission with parsed Moodle Q&A + real PDF bytes (>350KB chunked test via 400KB PDF)
    const pdfPayload = Buffer.alloc(400_000, 0x41);
    Buffer.from("%PDF-1.7\n").copy(pdfPayload, 0);
    const subRes = await worker.fetch(
      makeReq("/v1/submissions", {
        method: "POST",
        sessionToken: g1.sessionToken,
        body: {
          subjectCode: "SHS1105",
          subjectTitle: "General Mathematics",
          level: "shs11",
          notes: "Week 1-4 quiz review",
          parsedQa: [
            { question: "What is the domain of f(x) = 1/x?", answer: "All real numbers except 0", verified: true, evidenceType: "moodle_review_html" }
          ],
          attachments: [{ fileName: "genmath-notes.pdf", mimeType: "application/pdf", dataBase64: pdfPayload.toString("base64") }]
        }
      }),
      env
    );
    assert.equal(subRes.status, 201);
    const subBody = await subRes.json();
    assert.equal(subBody.submission.subjectCode, "SHS1105");
    assert.equal(subBody.submission.questionCount, 1);
    assert.equal(subBody.submission.attachmentCount, 1);
    assert.equal(subBody.submission.attachmentBytes, 400_000);
    assert.equal(db.submissionFiles.length, 2); // 400KB split across 2 chunks (350KB + 50KB)

    // Admin MCP list + inspect + download reassembly + merge auto-purge
    const subList = await (await worker.fetch(makeReq("/admin/community/submissions?status=pending", { authHeader: "Bearer test-community-mod-secret" }), env)).json();
    assert.equal(subList.submissions.length, 1);
    assert.equal(subList.pendingInboxBytes, 400_000);

    const subDetail = await (await worker.fetch(makeReq(`/admin/community/submissions/${subBody.submission.id}`, { authHeader: "Bearer test-community-mod-secret" }), env)).json();
    assert.equal(subDetail.submission.parsedQa.length, 1);
    assert.equal(subDetail.submission.attachments.length, 1);

    const fileId = subDetail.submission.attachments[0].fileId;
    const dlRes = await (await worker.fetch(makeReq(`/admin/community/submissions/${subBody.submission.id}/files/${fileId}`, { authHeader: "Bearer test-community-mod-secret" }), env)).json();
    assert.equal(dlRes.sizeBytes, 400_000);
    assert.equal(Buffer.from(dlRes.dataBase64, "base64").compare(pdfPayload), 0);

    const mergeRes = await (await worker.fetch(
      makeReq(`/admin/community/submissions/${subBody.submission.id}/status`, {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { status: "merged", reviewNote: "Merged into SHS1105" }
      }),
      env
    )).json();
    assert.equal(mergeRes.status, "merged");
    assert.equal(mergeRes.purgedFileChunks, 2);
    assert.equal(db.submissionFiles.length, 0); // Inbox Zero!

    // 12. Site Forum general channels (GENERAL, TOOLKIT, SHS)
    for (const ch of ["GENERAL", "TOOLKIT", "SHS"]) {
      const fPost = await worker.fetch(
        makeReq("/v1/comments", {
          method: "POST",
          sessionToken: g3.sessionToken,
          body: { subjectCode: ch, body: `Hello from ${ch} site forum channel!` }
        }),
        env
      );
      assert.equal(fPost.status, 201);
      const fGet = await (await worker.fetch(makeReq(`/v1/comments?subject=${ch}`), env)).json();
      assert.equal(fGet.total, 1);
      assert.equal(fGet.subjectCode, ch);
    }
    // Forum channels do not pollute course-only mostActiveSubjects
    const summaryAfterForum = await (await worker.fetch(makeReq("/v1/community/summary"), env)).json();
    assert.ok(summaryAfterForum.mostActiveSubjects.every((s) => !["GENERAL", "TOOLKIT", "SHS"].includes(s.subjectCode)));

    // 13. Official Maintainer posting via /admin/community/post + authorRole badges
    const mPostRes = await worker.fetch(
      makeReq("/admin/community/post", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { subjectCode: "TOOLKIT", body: "Official maintainer update: verified badge is live." }
      }),
      env
    );
    assert.equal(mPostRes.status, 201);
    const mPost = (await mPostRes.json()).comment;
    assert.equal(mPost.nickname, "AMAES Maintainer");
    assert.equal(mPost.authorRole, "maintainer");

    const toolkitList = await (await worker.fetch(makeReq("/v1/comments?subject=TOOLKIT"), env)).json();
    const maintainerRow = toolkitList.comments.find((c) => c.id === mPost.id);
    const guestRow = toolkitList.comments.find((c) => c.id !== mPost.id);
    assert.equal(maintainerRow.authorRole, "maintainer");
    assert.equal(guestRow.authorRole, "guest");

    console.log("Community interactions (Turnstile, guest sessions, nested comments, requests, votes, flags, summary, admin) tests PASSED");
  } finally {
    globalThis.fetch = origFetch;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
