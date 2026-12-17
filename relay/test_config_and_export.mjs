import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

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
  fetch: async (url) => {
    throw new Error(`Unexpected fetch ${url}`);
  }
});
vm.runInContext(workerSource, context, { filename: "worker.js" });
const worker = context.worker;

const remoteConfigStore = new Map();
let markedExported = false;
const env = {
  ADMIN_KEY: "test-admin-secret",
  EXPORT_SECRET: "super-secret-export-key",
  MIN_CLIENT_VERSION: "1.8.0",
  LATEST_CLIENT_VERSION: "2.0.0",
  MOODLE_SELECTORS_JSON: JSON.stringify({ quizForm: "#responseform" }),
  REMOTE_RULES_JSON: JSON.stringify({ copyCardCollapseMinItems: 2 }),
  PUBLIC_HOMEPAGE_URL: "https://portal.amaes-toolkit.example/",
  PUBLIC_SUPPORT_URL: "https://portal.amaes-toolkit.example/support",
  PUBLIC_REPO_URL: "https://github.com/amaes-toolkit-org/amaes-toolkit",
  PUBLIC_DATABASE_URL: "https://github.com/amaes-toolkit-org/database",
  PUBLIC_MIRROR_URL: "https://codeberg.org/amaes-toolkit-org/amaes-toolkit",
  PUBLIC_EXTENSION_URL: "https://portal.amaes-toolkit.example/extension",
  DB: {
    prepare(sql) {
      return {
        async run() { return { meta: { changes: 1 } }; },
        async all() {
          if (sql.includes("FROM community_submissions")) {
            return {
              results: [
                {
                  id: 10,
                  subject_code: "CS6204",
                  source: "review_screen",
                  evidence_type: "moodle_review",
                  payload_json: JSON.stringify({
                    questions: [{ question: "Q1", answer: "A1", verified: true }]
                  }),
                  created_at: 1700000000000
                }
              ]
            };
          }
          return { results: [] };
        },
        bind(...params) {
          return {
            async run() {
              if (sql.includes("UPDATE community_submissions SET status = 'exported'")) {
                markedExported = params[1] === 10;
              } else if (sql.includes("INSERT INTO remote_config_overrides")) {
                remoteConfigStore.set(params[0], params[1]);
              }
              return { meta: { changes: 1 } };
            },
            async first() {
              if (sql.includes("FROM remote_config_overrides WHERE key = 'announcement'")) {
                return remoteConfigStore.has("announcement")
                  ? { value_json: remoteConfigStore.get("announcement") }
                  : null;
              }
              if (sql.includes("FROM remote_config_overrides WHERE key = ?")) {
                return remoteConfigStore.has(params[0])
                  ? { value_json: remoteConfigStore.get(params[0]) }
                  : null;
              }
              return null;
            },
            async all() { return { results: [] }; }
          };
        }
      };
    }
  }
};

// 1a. Verify GET /v1/config defaults copyCardCollapseMinItems to 5 when REMOTE_RULES_JSON is omitted or omits it
const defaultRulesEnv = { ...env };
delete defaultRulesEnv.REMOTE_RULES_JSON;
const defaultConfigRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/config"), defaultRulesEnv);
assert.equal(defaultConfigRes.status, 200);
const defaultConfigData = await defaultConfigRes.json();
assert.equal(defaultConfigData.rules.copyCardCollapseMinItems, 5);

const partialRulesEnv = { ...env, REMOTE_RULES_JSON: JSON.stringify({ autoAnswerTextInputs: true }) };
const partialConfigRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/config"), partialRulesEnv);
assert.equal(partialConfigRes.status, 200);
const partialConfigData = await partialConfigRes.json();
assert.equal(partialConfigData.rules.copyCardCollapseMinItems, 5);
assert.equal(partialConfigData.rules.autoAnswerTextInputs, true);

// 1b. Verify GET /v1/config returns dynamic links without hardcoded legacy org names and honors env rule overrides
const configRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/config"), env);
assert.equal(configRes.status, 200);
const configData = await configRes.json();
assert.equal(configData.minVersion, "1.8.0");
assert.equal(configData.latestVersion, "2.0.0");
assert.equal(configData.links.homepage, "https://portal.amaes-toolkit.example/");
assert.equal(configData.links.mirror, "https://codeberg.org/amaes-toolkit-org/amaes-toolkit");
assert.equal(configData.flags.autoQuiz, true);
assert.equal(configData.selectors.quizForm, "#responseform");
assert.equal(configData.rules.copyCardCollapseMinItems, 2);
assert.deepEqual(configData.userscriptNotice, {
  enabled: true,
  standaloneTitle: "AMAES Toolkit userscript is discontinued",
  standaloneBody: "Install the official MV3 browser extension for continued updates, verified answers, and AI assistance.",
  standaloneCtaLabel: "Get Official Extension",
  standaloneCtaUrl: "https://portal.amaes-toolkit.example/extension",
  extensionActiveMode: "compact",
  extensionActiveTitle: "Official MV3 Extension Active",
  extensionActiveBody: "You can safely remove this discontinued userscript from your script manager.",
  dismissible: true
});

// 1b-ii. Verify USERSCRIPT_NOTICE_JSON env override merges cleanly over DEFAULT_USERSCRIPT_NOTICE
const envNoticeOverride = {
  ...env,
  USERSCRIPT_NOTICE_JSON: JSON.stringify({
    standaloneTitle: "Custom Env Banner Title",
    extensionActiveMode: "suppress"
  })
};
const envNoticeRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/config"), envNoticeOverride);
assert.equal(envNoticeRes.status, 200);
const envNoticeData = await envNoticeRes.json();
assert.equal(envNoticeData.userscriptNotice.standaloneTitle, "Custom Env Banner Title");
assert.equal(envNoticeData.userscriptNotice.extensionActiveMode, "suppress");
assert.equal(envNoticeData.userscriptNotice.enabled, true);
assert.equal(envNoticeData.userscriptNotice.dismissible, true);
assert.equal(envNoticeData.userscriptNotice.standaloneCtaUrl, "https://portal.amaes-toolkit.example/extension");
assert.equal(envNoticeData.userscriptNotice.extensionActiveTitle, "Official MV3 Extension Active");

// 1c. Verify POST /admin/config stores D1 overrides returned by GET /v1/config without redeploy
const adminRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/admin/config", {
  method: "POST",
  headers: {
    Authorization: "Bearer test-admin-secret",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    rules: { copyCardCollapseMinItems: 3, restrictedCourses: ["GE6301"] },
    themeVars: { "--amaes-embed-radius": "8px" },
    cssRules: { ".amaes-answer-copy-card": { "font-size": "13px" } },
    userscriptNotice: {
      standaloneTitle: "Remote D1 Userscript Notice",
      extensionActiveTitle: "Extension Installed (D1)",
      extensionActiveMode: "suppress",
      dismissible: false
    },
    announcement: "Hotfix live via remote config"
  })
}), env);
assert.equal(adminRes.status, 200);
const adminConfig = await adminRes.json();
assert.equal(adminConfig.rules.copyCardCollapseMinItems, 3);
assert.deepEqual(adminConfig.rules.restrictedCourses, ["GE6301"]);
assert.equal(adminConfig.themeVars["--amaes-embed-radius"], "8px");
assert.equal(adminConfig.cssRules[".amaes-answer-copy-card"]["font-size"], "13px");
assert.equal(adminConfig.userscriptNotice.standaloneTitle, "Remote D1 Userscript Notice");
assert.equal(adminConfig.userscriptNotice.extensionActiveTitle, "Extension Installed (D1)");
assert.equal(adminConfig.userscriptNotice.extensionActiveMode, "suppress");
assert.equal(adminConfig.userscriptNotice.dismissible, false);
assert.equal(adminConfig.userscriptNotice.enabled, true);
assert.equal(adminConfig.userscriptNotice.standaloneCtaUrl, "https://portal.amaes-toolkit.example/extension");
assert.equal(adminConfig.announcement, "Hotfix live via remote config");

const reflectedConfigRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/config"), envNoticeOverride);
assert.equal(reflectedConfigRes.status, 200);
const reflectedConfigData = await reflectedConfigRes.json();
assert.equal(reflectedConfigData.userscriptNotice.standaloneTitle, "Remote D1 Userscript Notice");
assert.equal(reflectedConfigData.userscriptNotice.extensionActiveTitle, "Extension Installed (D1)");
assert.equal(reflectedConfigData.userscriptNotice.extensionActiveMode, "suppress");
assert.equal(reflectedConfigData.userscriptNotice.dismissible, false);

// 1b. Verify GET /version returns 200 with minimumVersion, latestVersion, and updateUrl
const versionRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/version"), env);
assert.equal(versionRes.status, 200);
const versionData = await versionRes.json();
assert.equal(versionData.minimumVersion, "1.8.0");
assert.equal(versionData.latestVersion, "2.0.0");
assert.equal(versionData.updateUrl, "https://portal.amaes-toolkit.example/extension");

// 2. Verify GET /v1/export rejects missing/wrong secret
const unauthRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/export"), env);
assert.equal(unauthRes.status, 401);

// 3. Verify GET /v1/export is read-only and returns maxId/hasMore, then POST /v1/export/ack marks exported
const exportRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/export", {
  headers: { Authorization: "Bearer super-secret-export-key" }
}), env);
assert.equal(exportRes.status, 200);
const exportData = await exportRes.json();
assert.equal(exportData.submissionCount, 1);
assert.equal(exportData.subjectCount, 1);
assert.equal(exportData.maxId, 10);
assert.equal(exportData.hasMore, false);
assert.equal(exportData.subjects.CS6204.length, 1);
assert.equal(markedExported, false);

const ackRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/v1/export/ack", {
  method: "POST",
  headers: {
    Authorization: "Bearer super-secret-export-key",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ maxId: exportData.maxId })
}), env);
assert.equal(ackRes.status, 200);
const ackData = await ackRes.json();
assert.equal(ackData.ackedMaxId, 10);
assert.equal(markedExported, true);

// 1c. Verify /admin/* rejects unconfigured env (503) and rejects legacy default string (401)
const unconfiguredAdminRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/admin/killswitch", {
  method: "POST",
  headers: {
    Authorization: "Bearer amaes-admin-secret-2026",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ killSwitch: true })
}), { ...env, ADMIN_KEY: "", ADMIN_SECRET: "" });
assert.equal(unconfiguredAdminRes.status, 503);

const legacyDefaultAdminRes = await worker.fetch(new Request("https://api.amaes-toolkit.example/admin/killswitch", {
  method: "POST",
  headers: {
    Authorization: "Bearer amaes-admin-secret-2026",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ killSwitch: true })
}), env);
assert.equal(legacyDefaultAdminRes.status, 401);

console.log("Config indirection and D1 export relay tests PASSED");
