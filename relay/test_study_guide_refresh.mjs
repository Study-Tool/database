import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";

const requests = [];
const refreshRows = [];
let catalogBehavior = { mode: "ok" };

const DEFAULT_CATALOG_HTML = `
  <div class="row">
    <a class="card" href="/courses/cs/application-life-cycle-management-6302-cs">
      <div class="card-body">
        <h5 class="card-title">Application Life Cycle Management</h5>
        <h6 class="card-subtitle">CS-6302 - 12 answers</h6>
      </div>
    </a>
    <a class="card" href="https://amauoed.com/courses/cs/software-engineering-1-6209-cs">
      Software Engineering 1
    </a>
    <a class="card" href="/courses/cs/cs-6303-compiler-design">
      Compiler Design
    </a>
    <a class="card" href="https://evil.example/courses/cs/fake-9999-cs">
      Fake External Course CS-9999
    </a>
  </div>
`;

const fetchMock = async (input, init = {}) => {
  const url = String(input);
  requests.push({ url, method: init.method || "GET", body: init.body });
  if (url.includes("raw.githubusercontent.com")) {
    const isStudyGuideTier = url.includes("/data/study-guides/");
    const isLegacyTier = url.includes("/data/amauoed/");
    const code = url.split("/").pop().replace(/\.json$/, "");
    if (!isStudyGuideTier && !isLegacyTier && code === "CS6204") {
      return new Response(JSON.stringify({ subjectCode: code }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (isStudyGuideTier && code === "IT6200") {
      return new Response(JSON.stringify({ subjectCode: code }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    if (isLegacyTier && code === "IT6201") {
      return new Response(JSON.stringify({ subjectCode: code }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response("not found", {
      status: 404,
      headers: { "Content-Type": "application/json" }
    });
  }
  if (url === "https://amauoed.com/courses" || url.startsWith("https://catalog.example/")) {
    if (catalogBehavior.mode === "throw") {
      throw new Error("Simulated network timeout");
    }
    if (catalogBehavior.mode === "http_error") {
      return new Response("Bad Gateway", { status: catalogBehavior.status || 502 });
    }
    return new Response(catalogBehavior.html || DEFAULT_CATALOG_HTML, {
      status: 200,
      headers: { "Content-Type": "text/html" }
    });
  }
  if (url.endsWith("/labels")) return new Response("already exists", { status: 422 });
  if (url.endsWith("/issues")) return new Response(JSON.stringify({ number: 42 }), { status: 201 });
  throw new Error(`Unexpected request ${url}`);
};

const workerSource = fs.readFileSync(fileURLToPath(new URL("./worker.js", import.meta.url)), "utf8")
  .replace("export default {", "globalThis.worker = {");
const context = vm.createContext({
  Response,
  Request,
  URL,
  TextEncoder,
  crypto: webcrypto,
  btoa,
  atob,
  fetch: fetchMock
});
vm.runInContext(workerSource, context, { filename: "worker.js" });
const worker = context.worker;

const env = {
  PUBLIC_DATABASE_RAW_URL: "https://raw.githubusercontent.com/amaes-toolkit-org/database/main",
  DB: {
    prepare(sql) {
      return {
        async run() { return { meta: { changes: 0 } }; },
        bind(...params) {
          return {
            async run() {
              if (sql.includes("INSERT INTO study_guide_refresh_requests")) {
                const [installationHash, subjectCode, requestedAt, issueNumber] = params;
                const prior = refreshRows.find(row =>
                  row.installationHash === installationHash && row.subjectCode === subjectCode);
                if (prior) Object.assign(prior, { requestedAt, issueNumber });
                else refreshRows.push({ installationHash, subjectCode, requestedAt, issueNumber });
              }
              return { meta: { changes: 1 } };
            },
            async first() {
              if (!sql.includes("SELECT requested_at")) return null;
              const [subjectCode, installationHash, installationCutoff, globalCutoff] = params;
              return refreshRows.find(row => row.subjectCode === subjectCode &&
                ((row.installationHash === installationHash && row.requestedAt > installationCutoff) ||
                  row.requestedAt > globalCutoff)) || null;
            }
          };
        }
      };
    }
  }
};

function request(subjectCode, installationId = "random-installation-id-1234") {
  return new Request("https://relay.example/study-guides/refresh", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-AMAES-Installation": installationId
    },
    body: JSON.stringify({ subjectCode })
  });
}

const corsHeaders = { "Access-Control-Allow-Origin": "*" };

// 1. Primary data/<CODE>.json hit and dedupe
const queuedResponse = await worker.fetch(request("CS6204"), env, { corsHeaders });
assert.equal(queuedResponse.status, 202);
assert.deepEqual(await queuedResponse.json(), { success: true, queued: true, stored: "d1" });
assert.equal(requests.filter(item => item.url.endsWith("/issues")).length, 0);

const duplicateResponse = await worker.fetch(request("CS6204"), env, { corsHeaders });
assert.equal(duplicateResponse.status, 200);
assert.equal((await duplicateResponse.json()).duplicate, true);
assert.equal(requests.filter(item => item.url.endsWith("/issues")).length, 0);

// 2. Primary data/study-guides/<CODE>.json and legacy data/amauoed/<CODE>.json fallback (no catalog fetch needed)
const beforeCatalogCalls = requests.filter(item => item.url === "https://amauoed.com/courses").length;
const studyGuideTierResponse = await worker.fetch(request("IT6200"), env, { corsHeaders });
assert.equal(studyGuideTierResponse.status, 202);
assert.deepEqual(await studyGuideTierResponse.json(), { success: true, queued: true, stored: "d1" });
assert.equal(
  requests.filter(item => item.url === "https://amauoed.com/courses").length,
  beforeCatalogCalls,
  "data/study-guides/<CODE>.json hit must not trigger external catalog fetch"
);

const legacyTierResponse = await worker.fetch(request("IT6201"), env, { corsHeaders });
assert.equal(legacyTierResponse.status, 202);
assert.deepEqual(await legacyTierResponse.json(), { success: true, queued: true, stored: "d1" });
assert.equal(
  requests.filter(item => item.url === "https://amauoed.com/courses").length,
  beforeCatalogCalls,
  "legacy data/amauoed/<CODE>.json fallback hit must not trigger external catalog fetch"
);

// 3. Brand-new course CS6302 accepted via external catalog when data/, data/study-guides/, and data/amauoed/ are 404
const cs6302Response = await worker.fetch(request("CS6302"), env, { corsHeaders });
assert.equal(cs6302Response.status, 202);
assert.deepEqual(await cs6302Response.json(), { success: true, queued: true, stored: "d1" });
assert.ok(refreshRows.some(row => row.subjectCode === "CS6302"), "CS6302 must be queued in D1");

// 3b. Reversed-slug-only course (CS6209) and forward-slug course (CS6303) accepted via catalog
const cs6209Response = await worker.fetch(request("CS6209"), env, { corsHeaders });
assert.equal(cs6209Response.status, 202);
assert.ok(refreshRows.some(row => row.subjectCode === "CS6209"));

const cs6303Response = await worker.fetch(request("CS6303"), env, { corsHeaders });
assert.equal(cs6303Response.status, 202);
assert.ok(refreshRows.some(row => row.subjectCode === "CS6303"));

// 4. External domain course link in catalog HTML must be ignored (CS9999 -> 404)
const externalIgnored = await worker.fetch(request("CS9999"), env, { corsHeaders });
assert.equal(externalIgnored.status, 404);
assert.deepEqual(await externalIgnored.json(), { error: "Unknown course code" });

// 5. Catalog 200 miss (NOTACOURSE) returns 404
const unknownResponse = await worker.fetch(request("NOTACOURSE"), env, { corsHeaders });
assert.equal(unknownResponse.status, 404);
assert.deepEqual(await unknownResponse.json(), { error: "Unknown course code" });
assert.equal(requests.filter(item => item.url.endsWith("/issues")).length, 0);

// 6. Upstream catalog non-2xx and network errors return 503 (never misclassified as 404)
const customCatalogEnv = { ...env, STUDY_GUIDE_CATALOG_URL: "https://catalog.example/courses" };
catalogBehavior = { mode: "http_error", status: 502 };
const upstreamErrorRes = await worker.fetch(request("CS6400"), customCatalogEnv, { corsHeaders });
assert.equal(upstreamErrorRes.status, 503);
assert.deepEqual(await upstreamErrorRes.json(), { error: "Course catalog lookup failed" });
assert.equal(refreshRows.some(row => row.subjectCode === "CS6400"), false);

catalogBehavior = { mode: "throw" };
const networkErrorRes = await worker.fetch(request("CS6401"), customCatalogEnv, { corsHeaders });
assert.equal(networkErrorRes.status, 503);
assert.deepEqual(await networkErrorRes.json(), { error: "Course catalog lookup failed" });
assert.equal(refreshRows.some(row => row.subjectCode === "CS6401"), false);
assert.ok(requests.some(item => item.url === "https://catalog.example/courses"), "STUDY_GUIDE_CATALOG_URL override must be used");

// 6b. Legacy AMAUOED_CATALOG_URL alias continues working when STUDY_GUIDE_CATALOG_URL is unset
const legacyCatalogEnv = { ...env, AMAUOED_CATALOG_URL: "https://catalog.example/legacy-courses" };
const legacyCatalogRes = await worker.fetch(request("CS6402"), legacyCatalogEnv, { corsHeaders });
assert.equal(legacyCatalogRes.status, 503);
assert.ok(requests.some(item => item.url === "https://catalog.example/legacy-courses"), "AMAUOED_CATALOG_URL legacy alias must still work");

console.log("On-access study-guide refresh relay invariants passed");
