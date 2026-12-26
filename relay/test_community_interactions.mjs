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
  const media = new Map();
  const featureFlags = new Map();
  const dailyCounters = new Map();
  const messages = new Map();
  const ticketReplies = [];
  const ticketFiles = [];

  return {
    comments,
    commentVotes,
    requests,
    requestVotes,
    flags,
    submissions,
    submissionFiles,
    media,
    featureFlags,
    dailyCounters,
    messages,
    ticketReplies,
    ticketFiles,
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      return {
        bind(...args) {
          return {
            async first() {
              if (normalized.startsWith("SELECT writes FROM relay_daily_counters WHERE day = ?")) {
                const w = dailyCounters.get(args[0]);
                return w !== undefined ? { writes: w } : null;
              }
              if (normalized.startsWith("SELECT id, mime_type, data_base64, status FROM community_media WHERE id = ?")) {
                return media.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at FROM community_media WHERE id = ?")) {
                return media.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT id, guest_nickname, body FROM community_comments WHERE id = ?")) {
                return comments.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT COUNT(*) AS cnt FROM community_comments WHERE root_id = ? AND id != ?")) {
                const cnt = Array.from(comments.values()).filter((c) => c.root_id === args[0] && c.id !== args[1] && c.status !== "deleted").length;
                return { cnt };
              }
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
              if (normalized.startsWith("SELECT id, token_hash, category, sender_label, contact_hint, page_path, message, status") && normalized.includes("FROM maintainer_messages WHERE id = ?")) {
                return messages.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT COUNT(*) AS cnt FROM maintainer_ticket_files WHERE ticket_id = ?")) {
                const cnt = ticketFiles.filter((f) => f.ticket_id === args[0] && f.chunk_index === 0).length;
                return { cnt };
              }
              if (normalized.startsWith("SELECT id, status FROM maintainer_messages WHERE id = ?")) {
                return messages.get(args[0]) || null;
              }
              if (normalized.startsWith("SELECT COUNT(*) AS open_requests FROM course_requests")) {
                let open_requests = 0;
                for (const r of requests.values()) { if (r.status === "open") open_requests += 1; }
                return { open_requests };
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
              if (normalized.startsWith("SELECT id, subject_code, parent_id, root_id, depth, body, guest_hash, guest_nickname, user_id") && normalized.includes("WHERE root_id = ? OR id = ?")) {
                const [rootId] = args;
                return {
                  results: Array.from(comments.values())
                    .filter((c) => c.root_id === rootId || c.id === rootId)
                    .sort((a, b) => a.created_at.localeCompare(b.created_at))
                };
              }
              if (normalized.includes("FROM community_comments WHERE ") && normalized.includes("ORDER BY created_at DESC LIMIT ?")) {
                const limit = args[args.length - 1];
                const hasCursor = normalized.includes("created_at < ?");
                const cursor = hasCursor ? args[0] : "";
                let rows = Array.from(comments.values()).filter((c) => c.status !== "deleted");
                if (normalized.includes("media_status IN ('pending', 'unreviewed')") && !normalized.includes("reviewed_at IS NULL")) {
                  rows = rows.filter((c) => c.media_status === "pending" || c.media_status === "unreviewed");
                } else if (normalized.includes("reviewed_at IS NOT NULL")) {
                  rows = rows.filter((c) => c.reviewed_at && c.media_status !== "pending" && c.media_status !== "unreviewed" && c.flag_count === 0);
                } else if (normalized.includes("reviewed_at IS NULL")) {
                  rows = rows.filter((c) => !c.reviewed_at || c.media_status === "pending" || c.media_status === "unreviewed" || c.flag_count > 0 || c.status === "hidden");
                } else if (normalized.includes("flag_count > 0")) {
                  rows = rows.filter((c) => c.flag_count > 0 || c.status === "hidden");
                }
                if (cursor) rows = rows.filter((c) => c.created_at < cursor);
                rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
                return { results: rows.slice(0, limit) };
              }
              if (normalized.includes("FROM course_requests WHERE ") && normalized.includes("ORDER BY created_at DESC LIMIT ?")) {
                const limit = args[args.length - 1];
                const hasCursor = normalized.includes("created_at < ?");
                const cursor = hasCursor ? args[0] : "";
                let rows = Array.from(requests.values()).filter((r) => r.status !== "deleted");
                if (normalized.includes("reviewed_at IS NOT NULL")) {
                  rows = rows.filter((r) => r.reviewed_at && r.flag_count === 0);
                } else if (normalized.includes("reviewed_at IS NULL")) {
                  rows = rows.filter((r) => !r.reviewed_at || r.flag_count > 0 || r.status === "hidden");
                } else if (normalized.includes("flag_count > 0")) {
                  rows = rows.filter((r) => r.flag_count > 0 || r.status === "hidden");
                }
                if (cursor) rows = rows.filter((r) => r.created_at < cursor);
                rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
                return { results: rows.slice(0, limit) };
              }
              if (normalized.includes("FROM portal_answer_submissions WHERE ") && normalized.includes("ORDER BY created_at DESC LIMIT ?")) {
                const limit = args[args.length - 1];
                const hasCursor = normalized.includes("created_at < ?");
                const cursor = hasCursor ? args[0] : "";
                let rows = Array.from(submissions.values());
                if (normalized.includes("status = 'pending'")) rows = rows.filter((s) => s.status === "pending");
                else if (normalized.includes("status IN ('approved'")) rows = rows.filter((s) => s.status !== "pending");
                if (cursor) rows = rows.filter((s) => s.created_at < cursor);
                rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
                return { results: rows.slice(0, limit) };
              }
              if (normalized.startsWith("SELECT id, file_name, mime_type, size_bytes FROM portal_submission_files WHERE submission_id = ?")) {
                return {
                  results: submissionFiles.filter((f) => f.submission_id === args[0] && f.chunk_index === 0)
                };
              }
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
              if (normalized.includes("FROM maintainer_messages WHERE ")) {
                const limit = args[args.length - 1];
                const hasCursor = normalized.includes("created_at < ?");
                const cursor = hasCursor ? args[0] : "";
                let rows = Array.from(messages.values());
                if (normalized.includes("status = 'unread'")) rows = rows.filter((m) => m.status === "unread");
                else if (normalized.includes("status IN ('unread', 'replied')")) rows = rows.filter((m) => m.status === "unread" || m.status === "replied");
                else if (normalized.includes("status = 'archived'")) rows = rows.filter((m) => m.status === "archived");
                else if (normalized.includes("status = 'deleted'")) rows = rows.filter((m) => m.status === "deleted");
                if (cursor) rows = rows.filter((m) => m.created_at < cursor);
                rows.sort((a, b) => (b.last_message_at || b.created_at).localeCompare(a.last_message_at || a.created_at));
                return { results: rows.slice(0, limit) };
              }
              if (normalized.startsWith("SELECT id, sender_role, sender_label, body, created_at FROM maintainer_ticket_replies WHERE ticket_id = ?")) {
                return {
                  results: ticketReplies
                    .filter((r) => r.ticket_id === args[0])
                    .sort((a, b) => a.created_at.localeCompare(b.created_at))
                };
              }
              if (normalized.startsWith("SELECT id, reply_id, file_name, mime_type, size_bytes, created_at FROM maintainer_ticket_files WHERE ticket_id = ?")) {
                return {
                  results: ticketFiles
                    .filter((f) => f.ticket_id === args[0] && f.chunk_index === 0)
                    .sort((a, b) => a.created_at.localeCompare(b.created_at))
                };
              }
              if (normalized.startsWith("SELECT id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64 FROM maintainer_ticket_files WHERE ticket_id = ? AND id = ?")) {
                return {
                  results: ticketFiles
                    .filter((f) => f.ticket_id === args[0] && f.id === args[1])
                    .sort((a, b) => a.chunk_index - b.chunk_index)
                };
              }
              throw new Error(`Unexpected all() SQL: ${normalized}`);
            },
            async run() {
              if (normalized.startsWith("INSERT INTO feature_flags")) {
                const key = normalized.includes("'communityReadOnly'")
                  ? "communityReadOnly"
                  : (normalized.includes("'requireImagePreApproval'") ? "requireImagePreApproval" : "communityPauseReason");
                featureFlags.set(key, String(args[0]));
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO relay_daily_counters")) {
                const [day, writes] = args;
                dailyCounters.set(day, (dailyCounters.get(day) || 0) + Number(writes || 0));
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO community_media")) {
                const [id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at] = args;
                media.set(id, { id, comment_id, mime_type, size_bytes, width, height, data_base64, status, created_at });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_media SET status = 'pending' WHERE comment_id = ?")) {
                let changed = 0;
                for (const m of media.values()) {
                  if (m.comment_id === args[0]) { m.status = "pending"; changed += 1; }
                }
                return { meta: { changes: changed } };
              }
              if (normalized.startsWith("UPDATE community_media SET status = 'approved' WHERE comment_id = ?")) {
                let changed = 0;
                for (const m of media.values()) {
                  if (m.comment_id === args[0]) { m.status = "approved"; changed += 1; }
                }
                return { meta: { changes: changed } };
              }
              if (normalized.startsWith("DELETE FROM community_media WHERE comment_id = ?")) {
                let changed = 0;
                for (const [k, m] of media.entries()) {
                  if (m.comment_id === args[0]) { media.delete(k); changed += 1; }
                }
                return { meta: { changes: changed } };
              }
              if (normalized.startsWith("INSERT INTO community_comments") && normalized.includes("'maintainer_official'")) {
                const [id, subject_code, parent_id, root_id, depth, title, flair, body, created_at, updated_at, is_pinned, reviewed_at, media_type, media_url, media_id, media_status, media_alt, media_width, media_height] = args;
                comments.set(id, {
                  id, subject_code, parent_id, root_id, depth, title: title || "", flair: flair || "", body,
                  guest_hash: "maintainer_official",
                  guest_nickname: "AMAES Maintainer",
                  user_id: "maintainer_official",
                  upvotes: 1, flag_count: 0, status: "active", created_at, updated_at,
                  is_pinned: is_pinned || 0, reviewed_at: reviewed_at || null,
                  media_type: media_type || "", media_url: media_url || "", media_id: media_id || "",
                  media_status: media_status || "none", media_alt: media_alt || "",
                  media_width: media_width || 0, media_height: media_height || 0
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO community_comments")) {
                const [id, subject_code, parent_id, root_id, depth, title, flair, body, guest_hash, guest_nickname, created_at, updated_at, media_type, media_url, media_id, media_status, media_alt, media_width, media_height] = args;
                comments.set(id, {
                  id, subject_code, parent_id, root_id, depth, title: title || "", flair: flair || "", body, guest_hash, guest_nickname,
                  user_id: null, upvotes: 0, flag_count: 0, status: "active", created_at, updated_at,
                  is_pinned: 0, reviewed_at: null,
                  media_type: media_type || "", media_url: media_url || "", media_id: media_id || "",
                  media_status: media_status || "none", media_alt: media_alt || "",
                  media_width: media_width || 0, media_height: media_height || 0
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET is_pinned = ?")) {
                const [pinVal, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.is_pinned = pinVal; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET media_status = 'approved'")) {
                const [reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.media_status = "approved"; c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET media_status = 'rejected'")) {
                const [reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.media_status = "rejected"; c.media_url = ""; c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET flag_count = 0, reviewed_at = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.flag_count = 0; c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET flag_count = 0, reviewed_at = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const r = requests.get(id);
                if (!r) return { meta: { changes: 0 } };
                r.flag_count = 0; r.reviewed_at = reviewed_at; r.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET reviewed_at = ?, updated_at = ? WHERE id = ? AND reviewed_at IS NULL")) {
                const [reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c || c.reviewed_at || c.media_status === "pending" || c.media_status === "unreviewed" || c.flag_count !== 0 || c.status !== "active") {
                  return { meta: { changes: 0 } };
                }
                c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET reviewed_at = ?, updated_at = ? WHERE id = ? AND reviewed_at IS NULL")) {
                const [reviewed_at, updated_at, id] = args;
                const r = requests.get(id);
                if (!r || r.reviewed_at || r.flag_count !== 0 || (r.status !== "open" && r.status !== "fulfilled")) {
                  return { meta: { changes: 0 } };
                }
                r.reviewed_at = reviewed_at; r.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const r = requests.get(id);
                if (!r) return { meta: { changes: 0 } };
                r.reviewed_at = reviewed_at; r.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE community_comments SET status = ?, reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [status, reviewed_at, updated_at, id] = args;
                const c = comments.get(id);
                if (!c) return { meta: { changes: 0 } };
                c.status = status; c.reviewed_at = reviewed_at; c.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE course_requests SET status = ?, reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [status, reviewed_at, updated_at, id] = args;
                const r = requests.get(id);
                if (!r) return { meta: { changes: 0 } };
                r.status = status; r.reviewed_at = reviewed_at; r.updated_at = updated_at;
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
                  user_id: null, upvotes: 1, flag_count: 0, status: "open", reviewed_at: null, created_at, updated_at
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
              if (normalized.startsWith("INSERT INTO maintainer_messages")) {
                const [id, token_hash, category, sender_label, contact_hint, page_path, message, guest_hash, last_message_at, created_at, updated_at] = args;
                messages.set(id, {
                  id, token_hash, category, sender_label, contact_hint, page_path, message, guest_hash,
                  status: "unread", reply_count: 0, last_sender: "user", last_message_at,
                  reviewed_at: null, created_at, updated_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO maintainer_ticket_replies")) {
                if (normalized.includes("'user'")) {
                  const [id, ticket_id, sender_label, body, created_at] = args;
                  ticketReplies.push({ id, ticket_id, sender_role: "user", sender_label, body, created_at });
                } else {
                  const [id, ticket_id, body, created_at] = args;
                  ticketReplies.push({ id, ticket_id, sender_role: "maintainer", sender_label: "AMAES Maintainer", body, created_at });
                }
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = 'unread', reviewed_at = NULL, reply_count = reply_count + 1")) {
                const [last_message_at, updated_at, id] = args;
                const m = messages.get(id);
                if (!m) return { meta: { changes: 0 } };
                m.status = "unread"; m.reviewed_at = null; m.reply_count += 1;
                m.last_sender = "user"; m.last_message_at = last_message_at; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = ?, reviewed_at = ?, reply_count = reply_count + 1")) {
                const [status, reviewed_at, last_message_at, updated_at, id] = args;
                const m = messages.get(id);
                if (!m) return { meta: { changes: 0 } };
                m.status = status; m.reviewed_at = reviewed_at; m.reply_count += 1;
                m.last_sender = "maintainer"; m.last_message_at = last_message_at; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = 'archived', reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'unread'")) {
                const [reviewed_at, updated_at, id] = args;
                const m = messages.get(id);
                if (!m || m.status !== "unread") return { meta: { changes: 0 } };
                m.status = "archived"; m.reviewed_at = reviewed_at; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = 'archived', reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const m = messages.get(id);
                if (!m) return { meta: { changes: 0 } };
                m.status = "archived"; m.reviewed_at = reviewed_at; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = 'unread', reviewed_at = NULL, updated_at = ? WHERE id = ?")) {
                const [updated_at, id] = args;
                const m = messages.get(id);
                if (!m) return { meta: { changes: 0 } };
                m.status = "unread"; m.reviewed_at = null; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("UPDATE maintainer_messages SET status = 'deleted', reviewed_at = ?, updated_at = ? WHERE id = ?")) {
                const [reviewed_at, updated_at, id] = args;
                const m = messages.get(id);
                if (!m) return { meta: { changes: 0 } };
                m.status = "deleted"; m.reviewed_at = reviewed_at; m.updated_at = updated_at;
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("INSERT INTO maintainer_ticket_files")) {
                const [id, ticket_id, reply_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at] = args;
                ticketFiles.push({
                  id, ticket_id, reply_id, file_name, mime_type, size_bytes, chunk_index, total_chunks, data_base64, created_at
                });
                return { meta: { changes: 1 } };
              }
              if (normalized.startsWith("DELETE FROM maintainer_ticket_files WHERE ticket_id = ?")) {
                const before = ticketFiles.length;
                for (let i = ticketFiles.length - 1; i >= 0; i -= 1) {
                  if (ticketFiles[i].ticket_id === args[0]) ticketFiles.splice(i, 1);
                }
                return { meta: { changes: before - ticketFiles.length } };
              }
              throw new Error(`Unexpected run() SQL: ${normalized}`);
            }
          };
        },
        async first() {
          if (normalized.startsWith("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM community_media")) {
            let total = 0;
            for (const m of media.values()) total += m.size_bytes;
            return { total_bytes: total };
          }
          if (normalized.startsWith("SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM maintainer_ticket_files")) {
            let total = 0;
            for (const f of ticketFiles) if (f.chunk_index === 0) total += f.size_bytes;
            return { total_bytes: total };
          }
          if (normalized.startsWith("SELECT (SELECT COUNT(*) FROM maintainer_messages WHERE status = 'unread')")) {
            const mList = Array.from(messages.values());
            return {
              unread_messages: mList.filter((m) => m.status === "unread").length,
              replied_messages: mList.filter((m) => m.status === "replied").length,
              archived_messages: mList.filter((m) => m.status === "archived").length,
              deleted_messages: mList.filter((m) => m.status === "deleted").length
            };
          }
          if (normalized.startsWith("SELECT (SELECT COUNT(*) FROM community_comments WHERE media_status IN ('pending', 'unreviewed')")) {
            const cList = Array.from(comments.values());
            const rList = Array.from(requests.values());
            const sList = Array.from(submissions.values());
            return {
              pending_media: cList.filter((c) => (c.media_status === "pending" || c.media_status === "unreviewed") && c.status !== "deleted").length,
              flagged_comments: cList.filter((c) => (c.flag_count > 0 || c.status === "hidden") && c.status !== "deleted").length,
              flagged_requests: rList.filter((r) => (r.flag_count > 0 || r.status === "hidden") && r.status !== "deleted").length,
              unreviewed_comments: cList.filter((c) => !c.reviewed_at && c.status !== "deleted").length,
              unreviewed_requests: rList.filter((r) => !r.reviewed_at && r.status !== "deleted").length,
              pending_submissions: sList.filter((s) => s.status === "pending").length
            };
          }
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
          if (normalized.startsWith("SELECT COUNT(*) AS open_requests FROM course_requests")) {
            let open_requests = 0;
            for (const r of requests.values()) { if (r.status === "open") open_requests += 1; }
            return { open_requests };
          }
          throw new Error(`Unexpected unbound first() SQL: ${normalized}`);
        },
        async all() {
          if (normalized.startsWith("SELECT key, value FROM feature_flags")) {
            return { results: Array.from(featureFlags.entries()).map(([key, value]) => ({ key, value })) };
          }
          if (normalized.startsWith("SELECT id, subject_code, parent_id, root_id, depth, title, flair, body, guest_nickname, user_id, upvotes, status, is_pinned")) {
            return { results: Array.from(comments.values()).filter((c) => c.status !== "deleted") };
          }
          if (normalized.startsWith("SELECT id, subject_code, subject_title, note, guest_nickname, upvotes, status, created_at, updated_at FROM course_requests WHERE status != 'deleted'")) {
            return { results: Array.from(requests.values()).filter((r) => r.status !== "deleted") };
          }
          if (normalized.startsWith("SELECT month, metric_type, metric_key, views, updated_at FROM portal_monthly_stats")) {
            return { results: [] };
          }
          if (normalized.includes("GROUP BY subject_code")) {
            const counts = new Map();
            const excludeForum = normalized.includes("NOT IN ('GENERAL', 'TOOLKIT', 'SHS', 'REVIEWS')") || normalized.includes("NOT IN ('GENERAL', 'TOOLKIT', 'SHS')");
            for (const c of comments.values()) {
              if (c.status !== "active") continue;
              if (excludeForum && (c.subject_code === "GENERAL" || c.subject_code === "TOOLKIT" || c.subject_code === "SHS" || c.subject_code === "REVIEWS")) continue;
              const prev = counts.get(c.subject_code) || { subject_code: c.subject_code, comment_count: 0, last_activity_at: "" };
              prev.comment_count += 1;
              if (c.created_at > prev.last_activity_at) prev.last_activity_at = c.created_at;
              counts.set(c.subject_code, prev);
            }
            return { results: Array.from(counts.values()) };
          }
          if (normalized.startsWith("SELECT id, subject_code, parent_id, title, flair, body, guest_hash, guest_nickname, user_id, upvotes, created_at") && normalized.includes("FROM community_comments WHERE status = 'active'")) {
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
    assert.match(g2.nickname, /^(?:[A-Z][a-z]+){2,4}-\d{4}$/);

    // Filipino pet/meme/wildlife/food preferredNickname is accepted cleanly
    const phRes = await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.19",
        body: { turnstileToken: "valid-token-ph-123456", guestToken: "guest-uuid-ph-777777", preferredNickname: "PuyatBantay-4821" }
      }),
      env
    );
    assert.equal(phRes.status, 200);
    assert.equal((await phRes.json()).nickname, "PuyatBantay-4821");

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
      "   "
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

    // 12. Site Forum general channels (GENERAL, TOOLKIT, SHS, REVIEWS)
    for (const ch of ["GENERAL", "TOOLKIT", "SHS", "REVIEWS"]) {
      const fPost = await worker.fetch(
        makeReq("/v1/comments", {
          method: "POST",
          sessionToken: ch === "REVIEWS" ? g2.sessionToken : g3.sessionToken,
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
    assert.ok(summaryAfterForum.mostActiveSubjects.every((s) => !["GENERAL", "TOOLKIT", "SHS", "REVIEWS"].includes(s.subjectCode)));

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

    // 14. Pin & unpin discussion threads
    const pinRes = await worker.fetch(
      makeReq("/admin/community/moderate", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { targetType: "comment", targetId: mPost.id, action: "pin" }
      }),
      env
    );
    assert.equal(pinRes.status, 200);
    assert.equal((await pinRes.json()).isPinned, true);
    const pinnedList = await (await worker.fetch(makeReq("/v1/comments?subject=TOOLKIT"), env)).json();
    assert.equal(pinnedList.comments.find((c) => c.id === mPost.id).isPinned, true);

    // 15. Safe GIF picker + allowlisted GIF attachment (unapproved host rejected)
    const gifUnconf = await (await worker.fetch(makeReq("/v1/gifs/trending"), env)).json();
    assert.equal(gifUnconf.configured, false);

    // 15a. Direct browser KLIPY key exposure in /v1/comments and /v1/community/summary
    const unconfSummary = await (await worker.fetch(makeReq("/v1/community/summary"), { ...env, DB: createCommunityMockDb() })).json();
    assert.equal(unconfSummary.gifPickerEnabled, false);
    assert.equal(unconfSummary.klipyAppKey, undefined);

    const klipyEnv = { ...env, DB: createCommunityMockDb(), KLIPY_API_KEY: "test-klipy-web-prod-key" };
    const klipyComments = await (await worker.fetch(makeReq("/v1/comments?subject=GENERAL"), klipyEnv)).json();
    assert.equal(klipyComments.gifPickerEnabled, true);
    assert.equal(klipyComments.klipyAppKey, "test-klipy-web-prod-key");

    const klipySummary = await (await worker.fetch(makeReq("/v1/community/summary"), klipyEnv)).json();
    assert.equal(klipySummary.gifPickerEnabled, true);
    assert.equal(klipySummary.klipyAppKey, "test-klipy-web-prod-key");

    const klipyWebOverrideEnv = { ...klipyEnv, DB: createCommunityMockDb(), KLIPY_WEB_API_KEY: "test-klipy-web-override-key" };
    const klipyOverrideSummary = await (await worker.fetch(makeReq("/v1/community/summary"), klipyWebOverrideEnv)).json();
    assert.equal(klipyOverrideSummary.klipyAppKey, "test-klipy-web-override-key");

    const g4 = await (await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.44",
        body: { turnstileToken: "valid-ts-token-4444", guestToken: "guest-uuid-media-4444" }
      }),
      env
    )).json();

    const badGifRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: {
          subjectCode: "GENERAL",
          body: "",
          media: { type: "gif", url: "https://evil.example.com/tracker.gif" }
        }
      }),
      env
    );
    assert.equal(badGifRes.status, 400);

    // Reject dangerous/non-image external links (.svg, URL shorteners, custom ports, private IPs)
    for (const badLink of [
      "https://example.com/payload.svg",
      "https://bit.ly/fakeimg",
      "https://i.imgur.com:8443/pic.png",
      "https://127.0.0.1/local.png"
    ]) {
      const badLinkRes = await worker.fetch(
        makeReq("/v1/comments", {
          method: "POST",
          ip: "203.0.113.44",
          sessionToken: g4.sessionToken,
          body: { subjectCode: "GENERAL", body: "test", media: { type: "image_link", url: badLink } }
        }),
        env
      );
      assert.equal(badLinkRes.status, 400, `Should reject unsafe image link: ${badLink}`);
    }

    const goodGifRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: {
          subjectCode: "GENERAL",
          body: "",
          media: { type: "gif", url: "https://static.klipy.com/ii/sample.gif", alt: "Nice study meme", width: 300, height: 200 }
        }
      }),
      env
    );
    assert.equal(goodGifRes.status, 201);
    const goodGifBody = await goodGifRes.json();
    assert.equal(goodGifBody.comment.media.status, "approved");
    assert.equal(goodGifBody.comment.media.url, "https://static.klipy.com/ii/sample.gif");

    // 16. Guest WebP image upload defaults to Auto-Show, and toggles to Pre-Approval via /admin/community/settings
    const webpBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);

    // 16a. Default mode (requireImagePreApproval = false): auto-shows immediately
    const autoImgRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: {
          subjectCode: "GENERAL",
          body: "Auto-show study note diagram",
          media: {
            type: "image_upload",
            mimeType: "image/webp",
            dataBase64: webpBytes.toString("base64"),
            width: 640,
            height: 480
          }
        }
      }),
      env
    );
    assert.equal(autoImgRes.status, 201);
    const autoImgPost = (await autoImgRes.json()).comment;
    assert.equal(autoImgPost.media.status, "unreviewed");
    assert.ok(autoImgPost.media.url.startsWith("/v1/media/m_"));

    // 16b. Toggle Pre-Approval ON via /admin/community/settings -> guest images wait for moderator approval
    const toggleOnRes = await worker.fetch(
      makeReq("/admin/community/settings", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { requireImagePreApproval: true }
      }),
      env
    );
    assert.equal(toggleOnRes.status, 200);
    assert.equal((await toggleOnRes.json()).safety.requireImagePreApproval, true);

    const imgPostRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: {
          subjectCode: "GENERAL",
          body: "Check my circuit diagram note",
          media: {
            type: "image_upload",
            mimeType: "image/webp",
            dataBase64: webpBytes.toString("base64"),
            width: 800,
            height: 600
          }
        }
      }),
      env
    );
    assert.equal(imgPostRes.status, 201);
    const imgPost = (await imgPostRes.json()).comment;
    assert.equal(imgPost.media.status, "pending");
    assert.equal(imgPost.media.url, undefined); // Pending image URL is NOT exposed publicly

    const savedMediaId = db.comments.get(imgPost.id).media_id;
    assert.ok(savedMediaId.startsWith("m_"));

    // Public media endpoint returns 404 while pending
    const pubPendingRes = await worker.fetch(makeReq(`/v1/media/${savedMediaId}`), env);
    assert.equal(pubPendingRes.status, 404);

    // Moderator can preview pending image via /admin/community/media/:id (and portal CORS header is set)
    const modMediaRes = await worker.fetch(
      makeReq(`/admin/community/media/${savedMediaId}`, { authHeader: "Bearer test-community-mod-secret" }),
      env
    );
    assert.equal(modMediaRes.status, 200);
    assert.equal(modMediaRes.headers.get("Access-Control-Allow-Origin"), ORIGIN);

    // Auto-archive review-ack refuses to archive pending-media comments
    const ackBlocked = await (await worker.fetch(
      makeReq("/admin/community/review-ack", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { items: [{ targetType: "comment", targetId: imgPost.id }] }
      }),
      env
    )).json();
    assert.equal(ackBlocked.archivedCount, 0);

    // Approve media -> public GET /v1/media/:id serves image safely with sandbox CSP + nosniff
    const approveMediaRes = await worker.fetch(
      makeReq("/admin/community/moderate", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { targetType: "comment", targetId: imgPost.id, action: "approve_media" }
      }),
      env
    );
    assert.equal(approveMediaRes.status, 200);
    const pubApprovedRes = await worker.fetch(makeReq(`/v1/media/${savedMediaId}`), env);
    assert.equal(pubApprovedRes.status, 200);
    assert.equal(pubApprovedRes.headers.get("Content-Type"), "image/webp");
    assert.equal(pubApprovedRes.headers.get("X-Content-Type-Options"), "nosniff");
    assert.ok(pubApprovedRes.headers.get("Content-Security-Policy").includes("sandbox"));

    // 17. TikTok-style Moderation Deck feed + lazy thread replies + sanitized backup
    const modFeed = await (await worker.fetch(
      makeReq("/admin/community/mod-feed?filter=pending&limit=10", { authHeader: "Bearer test-community-mod-secret" }),
      env
    )).json();
    assert.ok(Array.isArray(modFeed.items));
    assert.ok(modFeed.safety && typeof modFeed.safety.dailyWriteCap === "number");

    const threadRes = await (await worker.fetch(
      makeReq(`/admin/community/thread/${mPost.id}`, { authHeader: "Bearer test-community-mod-secret" }),
      env
    )).json();
    assert.equal(threadRes.rootId, mPost.id);
    assert.ok(threadRes.comments.length >= 1);

    const backupRes = await (await worker.fetch(
      makeReq("/admin/community/backup", { authHeader: "Bearer test-community-mod-secret" }),
      env
    )).json();
    assert.equal(backupRes.schemaVersion, 1);
    assert.ok(backupRes.comments.length >= 1);
    assert.equal("guest_hash" in backupRes.comments[0], false); // Zero PII hashes in backup

    // 18. Emergency communityReadOnly kill-switch + automatic daily write circuit breaker
    const pauseOn = await (await worker.fetch(
      makeReq("/admin/community/pause", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { paused: true, reason: "Maintenance test pause" }
      }),
      env
    )).json();
    assert.equal(pauseOn.safety.communityReadOnly, true);

    const blockedWrite = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: { subjectCode: "GENERAL", body: "Should be paused right now" }
      }),
      env
    );
    assert.equal(blockedWrite.status, 503);
    assert.equal((await blockedWrite.json()).communityReadOnly, true);

    // Reading still works 100% while paused!
    const readWhilePaused = await worker.fetch(makeReq("/v1/comments?subject=GENERAL"), env);
    assert.equal(readWhilePaused.status, 200);
    assert.equal((await readWhilePaused.json()).communityReadOnly, true);

    // Resume community
    const pauseOff = await (await worker.fetch(
      makeReq("/admin/community/pause", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { paused: false }
      }),
      env
    )).json();
    assert.equal(pauseOff.safety.communityReadOnly, false);

    // Automatic 70% daily write circuit breaker trips when writes >= DAILY_D1_WRITE_SOFT_CAP
    const lowCapEnv = { ...env, DAILY_D1_WRITE_SOFT_CAP: "1", DAILY_D1_WRITE_FLUSH_EVERY: "1" };
    const todayKey = new Date().toISOString().slice(0, 10);
    db.dailyCounters.set(todayKey, 1);
    const autoPausedRes = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.44",
        sessionToken: g4.sessionToken,
        body: { subjectCode: "GENERAL", body: "Should trip automatic daily write cap" }
      }),
      lowCapEnv
    );
    assert.equal(autoPausedRes.status, 503);
    const autoPausedJson = await autoPausedRes.json();
    assert.equal(autoPausedJson.communityReadOnly, true);
    assert.equal(autoPausedJson.autoPaused, true);

    // 19. Forum hierarchy: optional root title & topic flair (Megathread reserved for Maintainer)
    db.dailyCounters.clear();
    const g5 = await (await worker.fetch(
      makeReq("/v1/guest/verify", {
        method: "POST",
        ip: "203.0.113.55",
        body: { turnstileToken: "valid-ts-token-5555", guestToken: "guest-uuid-flair-5555" }
      }),
      env
    )).json();

    const guestMegaBlocked = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.55",
        sessionToken: g5.sessionToken,
        body: { subjectCode: "GENERAL", title: "Fake megathread", flair: "Megathread", body: "Trying to impersonate" }
      }),
      env
    );
    assert.equal(guestMegaBlocked.status, 400);

    const guestFlairOk = await worker.fetch(
      makeReq("/v1/comments", {
        method: "POST",
        ip: "203.0.113.55",
        sessionToken: g5.sessionToken,
        body: { subjectCode: "GENERAL", title: "Midterm Study Tips", flair: "Study Tip", body: "Review lab quizzes early." }
      }),
      env
    );
    assert.equal(guestFlairOk.status, 201);
    const guestFlairPost = (await guestFlairOk.json()).comment;
    assert.equal(guestFlairPost.title, "Midterm Study Tips");
    assert.equal(guestFlairPost.flair, "Study Tip");

    const megaPostRes = await worker.fetch(
      makeReq("/admin/community/post", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: {
          subjectCode: "GENERAL",
          title: "Term Updates & Exam Tips",
          flair: "Megathread",
          pinned: true,
          body: "Official pinned megathread."
        }
      }),
      env
    );
    assert.equal(megaPostRes.status, 201);
    const megaPost = (await megaPostRes.json()).comment;
    assert.equal(megaPost.isPinned, true);
    assert.equal(megaPost.flair, "Megathread");
    assert.equal(megaPost.title, "Term Updates & Exam Tips");

    // 20. Dynamic Edge Open Graph PNG renderer (/v1/og) returns valid 1200x630 PNG
    const ogRes = await worker.fetch(makeReq("/v1/og?page=forum"), env);
    assert.equal(ogRes.status, 200);
    assert.equal(ogRes.headers.get("Content-Type"), "image/png");
    const ogBytes = new Uint8Array(await ogRes.arrayBuffer());
    // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
    assert.equal(ogBytes[0], 0x89);
    assert.equal(ogBytes[1], 0x50);
    assert.equal(ogBytes[2], 0x4e);
    assert.equal(ogBytes[3], 0x47);
    assert.ok(ogBytes.length > 5000);

    // 21. Private two-way Contact Maintainer tickets (/v1/contact + /mod inbox + replies)
    const createTkRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.77",
        body: {
          turnstileToken: "valid-ts-token-7777",
          category: "bug",
          senderLabel: "StudentAlex",
          email: "alex@example.com",
          pagePath: "/courses/computer-science/cs6205",
          message: "Question 14 answer looks outdated on the latest quiz."
        }
      }),
      env
    );
    assert.equal(createTkRes.status, 201);
    const createdTk = (await createTkRes.json()).ticket;
    assert.ok(createdTk.id.startsWith("tk_"));
    assert.ok(createdTk.accessToken.length >= 32);
    assert.equal(createdTk.messages.length, 1);

    // Wrong token cannot view ticket (404)
    const badTkRes = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${createdTk.id}`, {
        method: "GET",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0 Test",
          "X-AMAES-Ticket-Token": "wrong-token-value-1234567890123456"
        }
      }),
      env
    );
    assert.equal(badTkRes.status, 404);

    // Valid token reads ticket
    const getTkRes = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${createdTk.id}`, {
        method: "GET",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0 Test",
          "X-AMAES-Ticket-Token": createdTk.accessToken
        }
      }),
      env
    );
    assert.equal(getTkRes.status, 200);
    const loadedTk = (await getTkRes.json()).ticket;
    assert.equal(loadedTk.id, createdTk.id);
    assert.equal(loadedTk.messages.length, 1);

    // Admin sees unread ticket in Messages tab
    const modMsgFeed = await (await worker.fetch(
      makeReq("/admin/community/mod-feed?filter=messages", {
        method: "GET",
        authHeader: "Bearer test-community-mod-secret"
      }),
      env
    )).json();
    assert.equal(modMsgFeed.counts.unreadMessages, 1);
    assert.equal(modMsgFeed.items[0].itemType, "message");
    assert.equal(modMsgFeed.items[0].id, createdTk.id);
    assert.equal(modMsgFeed.items[0].pagePath, "/courses/computer-science/cs6205");

    // Admin replies to ticket
    const modReplyRes = await worker.fetch(
      makeReq(`/admin/community/messages/${createdTk.id}/reply`, {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { body: "Thanks! Can you share which option was marked right?" }
      }),
      env
    );
    assert.equal(modReplyRes.status, 201);
    const modReplyData = await modReplyRes.json();
    assert.equal(modReplyData.status, "replied");

    // User fetches ticket and sees Maintainer reply, then sends follow-up reply
    const getAfterMod = await (await worker.fetch(
      new Request(`https://relay.example/v1/contact/${createdTk.id}`, {
        method: "GET",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0 Test",
          "X-AMAES-Ticket-Token": createdTk.accessToken
        }
      }),
      env
    )).json();
    assert.equal(getAfterMod.ticket.messages.length, 2);
    assert.equal(getAfterMod.ticket.messages[1].senderRole, "maintainer");

    const userFollowUp = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${createdTk.id}/reply`, {
        method: "POST",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0 Test",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.77",
          "X-AMAES-Ticket-Token": createdTk.accessToken
        },
        body: JSON.stringify({ message: "Option B was marked correct in our graded review." })
      }),
      env
    );
    assert.equal(userFollowUp.status, 201);
    assert.equal((await userFollowUp.json()).status, "unread");

    // Admin closes ticket -> user cannot reply anymore (409)
    const closeTk = await worker.fetch(
      makeReq("/admin/community/moderate", {
        method: "POST",
        authHeader: "Bearer test-community-mod-secret",
        body: { targetType: "message", targetId: createdTk.id, action: "archive" }
      }),
      env
    );
    assert.equal(closeTk.status, 200);
    const closedReply = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${createdTk.id}/reply`, {
        method: "POST",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0 Test",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.77",
          "X-AMAES-Ticket-Token": createdTk.accessToken
        },
        body: JSON.stringify({ message: "Should be blocked because ticket is closed." })
      }),
      env
    );
    assert.equal(closedReply.status, 409);

    // 22. Contact optional email validation & multi-layer spam filter
    const badEmailRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.78",
        body: {
          turnstileToken: "valid-ts-token-7801",
          category: "general",
          email: "not-a-valid-email",
          message: "This has a valid message body but bad email."
        }
      }),
      env
    );
    assert.equal(badEmailRes.status, 400);

    const spamKeywordRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.78",
        body: {
          turnstileToken: "valid-ts-token-7802",
          category: "general",
          message: "Buy followers and crypto signals now for guaranteed profit!"
        }
      }),
      env
    );
    assert.equal(spamKeywordRes.status, 400);
    assert.equal((await spamKeywordRes.json()).spamBlocked, true);

    const spamLinksRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.78",
        body: {
          turnstileToken: "valid-ts-token-7803",
          category: "general",
          message: "Check https://a.example https://b.example https://c.example right now"
        }
      }),
      env
    );
    assert.equal(spamLinksRes.status, 400);
    assert.equal((await spamLinksRes.json()).spamBlocked, true);

    const spamRepeatRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.78",
        body: {
          turnstileToken: "valid-ts-token-7804",
          category: "general",
          message: "hellooooooooooooooo spam flood test"
        }
      }),
      env
    );
    assert.equal(spamRepeatRes.status, 400);
    assert.equal((await spamRepeatRes.json()).spamBlocked, true);

    const dupMsgRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.77",
        body: {
          turnstileToken: "valid-ts-token-7805",
          category: "bug",
          message: "Question 14 answer looks outdated on the latest quiz."
        }
      }),
      env
    );
    assert.equal(dupMsgRes.status, 429);

    const fastBotRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.79",
        body: {
          turnstileToken: "valid-ts-token-7806",
          category: "general",
          formOpenedAt: Date.now(),
          message: "Automated instant form submit should be blocked."
        }
      }),
      env
    );
    assert.equal(fastBotRes.status, 400);

    // 23. Ticket private image & document attachments
    const tinyPdfB64 = Buffer.from("%PDF-1.4\n%test takedown document\n", "utf8").toString("base64");
    const attTicketRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.80",
        body: {
          turnstileToken: "valid-ts-token-8001",
          category: "takedown",
          senderLabel: "DocOwner",
          message: "Attached proof document for removal request.",
          attachments: [
            { fileName: "proof.pdf", mimeType: "application/pdf", dataBase64: tinyPdfB64 }
          ]
        }
      }),
      env
    );
    assert.equal(attTicketRes.status, 201);
    const attTk = (await attTicketRes.json()).ticket;
    assert.equal(attTk.messages[0].attachments.length, 1);
    const ticketFileId = attTk.messages[0].attachments[0].fileId;
    assert.ok(ticketFileId.startsWith("tf_"));

    // Owner downloads file with token; wrong token fails
    const badFileRes = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${attTk.id}/files/${ticketFileId}`, {
        method: "GET",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0",
          "X-AMAES-Ticket-Token": "wrong-token-value-1234567890123456"
        }
      }),
      env
    );
    assert.equal(badFileRes.status, 404);

    const ownerFileRes = await worker.fetch(
      new Request(`https://relay.example/v1/contact/${attTk.id}/files/${ticketFileId}`, {
        method: "GET",
        headers: {
          Origin: "https://study-tool-amaes.pages.dev",
          "User-Agent": "Mozilla/5.0",
          "X-AMAES-Ticket-Token": attTk.accessToken
        }
      }),
      env
    );
    assert.equal(ownerFileRes.status, 200);
    assert.equal((await ownerFileRes.json()).fileName, "proof.pdf");

    // Maintainer downloads file in /mod
    const modFileRes = await worker.fetch(
      makeReq(`/admin/community/messages/${attTk.id}/files/${ticketFileId}`, {
        method: "GET",
        authHeader: "Bearer test-community-mod-secret"
      }),
      env
    );
    assert.equal(modFileRes.status, 200);
    assert.equal((await modFileRes.json()).mimeType, "application/pdf");

    // Spoofed magic bytes rejected
    const badMagicRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.81",
        body: {
          turnstileToken: "valid-ts-token-8002",
          category: "bug",
          message: "Trying to upload fake PDF bytes.",
          attachments: [
            { fileName: "fake.pdf", mimeType: "application/pdf", dataBase64: Buffer.from("NOT_A_PDF_HEADER_12345").toString("base64") }
          ]
        }
      }),
      env
    );
    assert.equal(badMagicRes.status, 400);

    // Fill-in-the-blank underscores & long portal path should NOT false-positive spam filter
    const studentBlankRes = await worker.fetch(
      makeReq("/v1/contact", {
        method: "POST",
        ip: "203.0.113.82",
        body: {
          turnstileToken: "valid-ts-token-8201",
          category: "wrong_answer",
          message: "Question says: The OSI transport layer uses ________ protocol on /courses/computer-science/audio-and-video-production-digital-imaging-cs6321#q-14"
        }
      }),
      env
    );
    assert.equal(studentBlankRes.status, 201);

    console.log("Community interactions (Turnstile, guest sessions, nested comments, requests, votes, flags, media, pinning, hierarchy, dynamic OG, private tickets + attachments, spam filter, mod-feed, circuit breaker) tests PASSED");
  } finally {
    globalThis.fetch = origFetch;
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
