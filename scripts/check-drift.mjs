import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const OPENAPI_URL = "https://www.tryleap.ai/docs/openapi.json";
const SNAPSHOT_PATH = resolve(ROOT, "openapi/openapi.json");
const GENERATED_PATH = resolve(ROOT, "src/generated/schema.d.ts");
const CLIENT_PATH = resolve(ROOT, "src/client.ts");
const DIST_ENTRY = resolve(ROOT, "dist/index.js");
const PKG_PATH = resolve(ROOT, "package.json");

const SECRET_PATTERNS = [
  { label: "Leap API key", regex: /\bleap_[A-Za-z0-9_-]{16,}\b/g },
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { label: "GitHub PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { label: "Stripe/OpenAI key", regex: /\bsk(?:_live_|_test_|-)[A-Za-z0-9_-]{16,}\b/g },
  { label: "AWS key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: "Private key block", regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g },
];

function extractOperations(spec) {
  const ops = [];
  for (const [pathTemplate, methods] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methods)) {
      if (["get", "post", "put", "patch", "delete"].includes(method) && op?.operationId) {
        ops.push({ pathTemplate, method: method.toUpperCase(), op });
      }
    }
  }
  return ops.sort((a, b) => a.op.operationId.localeCompare(b.op.operationId));
}

function extractCoveredOperations(clientSource) {
  const match = clientSource.match(
    /export const COVERED_OPERATIONS\s*=\s*\[([\s\S]*?)\]\s*as const/,
  );
  if (!match) {
    throw new Error("Could not find COVERED_OPERATIONS in src/client.ts");
  }
  return [...match[1].matchAll(/"([A-Za-z0-9_]+)"/g)].map((m) => m[1]).sort();
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function resolveParam(spec, param) {
  if (!param.$ref) return param;
  const name = param.$ref.split("/").pop();
  return spec.components?.parameters?.[name] ?? param;
}

function buildOperationCases(leap) {
  const sampleBytes = new Uint8Array([9, 8, 7, 6]);
  return [
    {
      opId: "cancelGeneration",
      call: () => leap.generations.cancel("gen_1/sub"),
      path: "/v1/generations/gen_1%2Fsub/cancel",
    },
    {
      opId: "completeUpload",
      call: () => leap.uploads.complete("file_up_7", { filename: "clip-final.mp4" }),
      path: "/v1/uploads/file_up_7/complete",
      json: { filename: "clip-final.mp4" },
    },
    {
      opId: "createBatch",
      call: () =>
        leap.batches.create(
          { requests: [{ model: "black-forest-labs/flux-2-pro", input: { prompt: "batch test" } }] },
          { idempotencyKey: "batch-key-1" },
        ),
      path: "/v1/batches",
      json: { requests: [{ model: "black-forest-labs/flux-2-pro", input: { prompt: "batch test" } }] },
      headers: { "idempotency-key": "batch-key-1" },
    },
    {
      opId: "createCharacter",
      call: () => leap.characters.create({ name: "Ada", file_ids: ["file_ref_1"] }),
      path: "/v1/characters",
      json: { name: "Ada", file_ids: ["file_ref_1"] },
    },
    {
      opId: "createGeneration",
      call: () =>
        leap.generations.create(
          { model: "black-forest-labs/flux-2-pro", input: { prompt: "sunset" } },
          { idempotencyKey: "gen-key-1", waitSeconds: 12 },
        ),
      path: "/v1/generations",
      json: { model: "black-forest-labs/flux-2-pro", input: { prompt: "sunset" } },
      headers: { "idempotency-key": "gen-key-1", prefer: "wait=12" },
    },
    {
      opId: "createQuote",
      call: () =>
        leap.quotes.create({ model: "google/veo-3.1-fast", input: { prompt: "waves", duration: 4 } }),
      path: "/v1/quotes",
      json: { model: "google/veo-3.1-fast", input: { prompt: "waves", duration: 4 } },
    },
    {
      opId: "createUpload",
      call: () => leap.uploads.create({ content_type: "video/mp4", bytes: 4096, filename: "clip.mp4" }),
      path: "/v1/uploads",
      json: { content_type: "video/mp4", bytes: 4096, filename: "clip.mp4" },
    },
    {
      opId: "createWebhookEndpoint",
      call: () =>
        leap.webhooks.endpoints.create({
          url: "https://example.com/hook",
          events: ["generation.succeeded"],
        }),
      path: "/v1/webhook_endpoints",
      json: { url: "https://example.com/hook", events: ["generation.succeeded"] },
    },
    {
      opId: "deleteCharacter",
      call: () => leap.characters.delete("chr_9"),
      path: "/v1/characters/chr_9",
    },
    {
      opId: "deleteFile",
      call: () => leap.files.delete("file_del_3"),
      path: "/v1/files/file_del_3",
    },
    {
      opId: "deleteWebhookEndpoint",
      call: () => leap.webhooks.endpoints.delete("we_del_2"),
      path: "/v1/webhook_endpoints/we_del_2",
    },
    {
      opId: "keepGenerationOutput",
      call: () => leap.generations.keepOutput("gen_keep_4", 2),
      path: "/v1/generations/gen_keep_4/outputs/2/file",
    },
    {
      opId: "listCharacters",
      call: () => leap.characters.list({ limit: 7, cursor: "cur_char_2" }),
      path: "/v1/characters",
      query: { limit: "7", cursor: "cur_char_2" },
    },
    {
      opId: "listEventDeliveries",
      call: () => leap.webhooks.events.listDeliveries("evt_deliv_8", { limit: 6, cursor: "cur_d1" }),
      path: "/v1/events/evt_deliv_8/deliveries",
      query: { limit: "6", cursor: "cur_d1" },
    },
    {
      opId: "listEvents",
      call: () => leap.webhooks.events.list({ type: "generation.succeeded", limit: 9, cursor: "cur_e1" }),
      path: "/v1/events",
      query: { type: "generation.succeeded", limit: "9", cursor: "cur_e1" },
    },
    {
      opId: "listGenerations",
      call: () =>
        leap.generations.list({
          limit: 5,
          cursor: "cur_g1",
          model: "leap/product-photo@1",
          source: "api",
          status: "queued",
        }),
      path: "/v1/generations",
      query: {
        limit: "5",
        cursor: "cur_g1",
        model: "leap/product-photo@1",
        source: "api",
        status: "queued",
      },
    },
    {
      opId: "listModels",
      call: () => leap.models.list(),
      path: "/v1/models",
    },
    {
      opId: "listPublicModels",
      call: () => leap.publicModels.list(),
      path: "/v1/public/models",
    },
    {
      opId: "listWebhookEndpoints",
      call: () => leap.webhooks.endpoints.list({ limit: 4, cursor: "cur_we1" }),
      path: "/v1/webhook_endpoints",
      query: { limit: "4", cursor: "cur_we1" },
    },
    {
      opId: "redeliverEvent",
      call: () => leap.webhooks.events.redeliver("evt_redeliv_5", { endpoint_id: "we_target_1" }),
      path: "/v1/events/evt_redeliv_5/redeliver",
      json: { endpoint_id: "we_target_1" },
    },
    {
      opId: "retrieveBatch",
      call: () => leap.batches.retrieve("batch_7", { waitSeconds: 4 }),
      path: "/v1/batches/batch_7",
      headers: { prefer: "wait=4" },
    },
    {
      opId: "retrieveCharacter",
      call: () => leap.characters.retrieve("chr_5"),
      path: "/v1/characters/chr_5",
    },
    {
      opId: "retrieveCredits",
      call: () => leap.credits.retrieve(),
      path: "/v1/credits",
    },
    {
      opId: "retrieveDefaultWebhookSecret",
      call: () => leap.webhooks.retrieveDefaultSecret(),
      path: "/v1/webhooks/default/secret",
    },
    {
      opId: "retrieveEvent",
      call: () => leap.webhooks.events.retrieve("evt_4"),
      path: "/v1/events/evt_4",
    },
    {
      opId: "retrieveFile",
      call: () => leap.files.retrieve("file_get_6"),
      path: "/v1/files/file_get_6",
    },
    {
      opId: "retrieveGeneration",
      call: () => leap.generations.retrieve("gen_get_8", { waitSeconds: 11 }),
      path: "/v1/generations/gen_get_8",
      headers: { prefer: "wait=11" },
    },
    {
      opId: "retrieveModel",
      label: "retrieveModel(creator/name)",
      call: () => leap.models.retrieve("leap/product-photo@1"),
      path: "/v1/models/leap/product-photo%401",
    },
    {
      opId: "retrieveModel",
      label: "retrieveModel(creator, name)",
      call: () => leap.models.retrieve("black-forest-labs", "flux-2-pro"),
      path: "/v1/models/black-forest-labs/flux-2-pro",
    },
    {
      opId: "retrievePublicModel",
      call: () => leap.publicModels.retrieve("leap", "product-photo@1"),
      path: "/v1/public/models/leap/product-photo%401",
    },
    {
      opId: "retrieveWebhookEndpoint",
      call: () => leap.webhooks.endpoints.retrieve("we_get_3"),
      path: "/v1/webhook_endpoints/we_get_3",
    },
    {
      opId: "rotateWebhookSecret",
      call: () => leap.webhooks.endpoints.rotateSecret("we_rot_1"),
      path: "/v1/webhook_endpoints/we_rot_1/rotate_secret",
    },
    {
      opId: "testWebhookEndpoint",
      call: () => leap.webhooks.endpoints.test("we_test_9"),
      path: "/v1/webhook_endpoints/we_test_9/test",
    },
    {
      opId: "updateCharacter",
      call: () => leap.characters.update("chr_upd_2", { name: "Ada v2" }),
      path: "/v1/characters/chr_upd_2",
      json: { name: "Ada v2" },
    },
    {
      opId: "uploadFile",
      call: () => leap.files.uploadImage(sampleBytes, { contentType: "image/webp", filename: "a b.webp" }),
      path: "/v1/files",
      query: { filename: "a b.webp" },
      rawBytes: sampleBytes,
      headers: { "content-type": "image/webp" },
    },
    {
      opId: "updateWebhookEndpoint",
      call: () => leap.webhooks.endpoints.update("we_upd_4", { enabled: false }),
      path: "/v1/webhook_endpoints/we_upd_4",
      json: { enabled: false },
    },
  ];
}

const errors = [];
const snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
const clientSource = readFileSync(CLIENT_PATH, "utf8");

// 1. Version match
const versionMatch = clientSource.match(/export const SDK_VERSION\s*=\s*"([^"]+)"/);
if (!versionMatch || versionMatch[1] !== pkg.version) {
  errors.push(
    `SDK_VERSION (${versionMatch?.[1] ?? "missing"}) does not match package.json version (${pkg.version}).`,
  );
}

// 2. Generated schema.d.ts matches openapi/openapi.json
const tmpDir = mkdtempSync(join(tmpdir(), "leap-js-drift-"));
try {
  const expectedPath = join(tmpDir, "schema.d.ts");
  const bin = resolve(ROOT, "node_modules/.bin/openapi-typescript");
  execFileSync(bin, [SNAPSHOT_PATH, "-o", expectedPath], { cwd: ROOT, stdio: "pipe" });
  const actual = readFileSync(GENERATED_PATH, "utf8");
  const expected = readFileSync(expectedPath, "utf8");
  if (actual !== expected) {
    errors.push("src/generated/schema.d.ts drifted from openapi/openapi.json. Run `npm run generate`.");
  }
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

// 3. Every OpenAPI operationId is listed in COVERED_OPERATIONS AND exact-verified on the wire
const specEntries = extractOperations(snapshot);
const specMap = new Map(specEntries.map((entry) => [entry.op.operationId, entry]));
const specOps = specEntries.map((entry) => entry.op.operationId);
const coveredOps = extractCoveredOperations(clientSource);
const missingOps = specOps.filter((op) => !coveredOps.includes(op));
const extraOps = coveredOps.filter((op) => !specOps.includes(op));
if (missingOps.length > 0) {
  errors.push(`Uncovered OpenAPI operations: ${missingOps.join(", ")}`);
}
if (extraOps.length > 0) {
  errors.push(`Stale operations in COVERED_OPERATIONS not in OpenAPI: ${extraOps.join(", ")}`);
}

if (!existsSync(DIST_ENTRY)) {
  errors.push("dist/index.js is missing. Run `npm run build` before `npm run check:drift`.");
} else {
  const { Leap } = await import(pathToFileURL(DIST_ENTRY).href);
  const recorded = [];
  const mockFetch = async (url, init) => {
    recorded.push({ url: String(url), init });
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const leap = new Leap({ apiKey: "mock_key_contract", fetch: mockFetch, maxRetries: 0 });
  const cases = buildOperationCases(leap);
  const testedOps = new Set(cases.map((c) => c.opId));

  for (const opId of specOps) {
    if (!testedOps.has(opId)) {
      errors.push(`Missing wire-contract test case for OpenAPI operation: ${opId}`);
    }
  }
  for (const opId of testedOps) {
    if (!specMap.has(opId)) {
      errors.push(`Stale wire-contract test case in scripts/check-drift.mjs: ${opId}`);
    }
  }

  for (const testCase of cases) {
    const specEntry = specMap.get(testCase.opId);
    if (!specEntry) continue;
    const { pathTemplate, method, op } = specEntry;
    const label = testCase.label ?? testCase.opId;

    recorded.length = 0;
    try {
      await testCase.call();
    } catch (err) {
      errors.push(`Wire-contract call failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    if (recorded.length !== 1) {
      errors.push(`${label}: expected 1 HTTP call, got ${recorded.length}`);
      continue;
    }

    const { url, init } = recorded[0];
    const parsedUrl = new URL(url);
    const pathRegex = new RegExp(`^${pathTemplate.replace(/\{[^}]+\}/g, "[^/]+")}$`);
    const headers = new Headers(init.headers);
    const params = (op.parameters || []).map((p) => resolveParam(snapshot, p));
    const isPublic = Array.isArray(op.security) && op.security.length === 0;

    if ((init.method || "GET").toUpperCase() !== method) {
      errors.push(`${label}: HTTP method ${init.method} !== OpenAPI ${method}`);
    }
    if (!pathRegex.test(parsedUrl.pathname)) {
      errors.push(`${label}: path ${parsedUrl.pathname} does not match OpenAPI ${pathTemplate}`);
    }
    if (parsedUrl.pathname !== testCase.path) {
      errors.push(`${label}: exact path ${parsedUrl.pathname} !== expected ${testCase.path}`);
    }
    if (isPublic && headers.has("x-api-key")) {
      errors.push(`${label}: public endpoint must not send x-api-key`);
    }
    if (!isPublic && !headers.has("x-api-key")) {
      errors.push(`${label}: authenticated endpoint did not send x-api-key`);
    }
    if (!isPublic && init.redirect !== "manual") {
      errors.push(`${label}: authenticated endpoint must set redirect: "manual"`);
    }

    const expectedQuery = testCase.query ?? {};
    const actualQuery = Object.fromEntries(parsedUrl.searchParams.entries());
    if (JSON.stringify(Object.entries(actualQuery).sort()) !== JSON.stringify(Object.entries(expectedQuery).sort())) {
      errors.push(`${label}: query ${JSON.stringify(actualQuery)} !== expected ${JSON.stringify(expectedQuery)}`);
    }
    for (const queryKey of parsedUrl.searchParams.keys()) {
      if (!params.some((p) => p.in === "query" && p.name === queryKey)) {
        errors.push(`${label}: undeclared query parameter "${queryKey}"`);
      }
    }

    for (const headerName of ["idempotency-key", "prefer"]) {
      const expectedHeader = params.some(
        (p) => p.in === "header" && p.name.toLowerCase() === headerName,
      );
      if (headers.has(headerName) !== expectedHeader) {
        errors.push(`${label}: header "${headerName}" sent=${headers.has(headerName)} !== OpenAPI ${expectedHeader}`);
      }
    }
    if (testCase.headers) {
      for (const [k, v] of Object.entries(testCase.headers)) {
        if (headers.get(k) !== v) {
          errors.push(`${label}: header "${k}"="${headers.get(k)}" !== expected "${v}"`);
        }
      }
    }

    const expectsBody = Boolean(op.requestBody);
    const sentBody = init.body !== undefined;
    if (expectsBody !== sentBody) {
      errors.push(`${label}: body sent=${sentBody} !== OpenAPI requestBody=${expectsBody}`);
    }
    if (expectsBody && op.requestBody?.content) {
      const ct = headers.get("content-type");
      if (!ct || !(ct in op.requestBody.content)) {
        errors.push(`${label}: content-type "${ct}" is not allowed by OpenAPI (${Object.keys(op.requestBody.content).join(", ")})`);
      }
    }
    if (testCase.json !== undefined) {
      let actualJson;
      try {
        actualJson = JSON.parse(String(init.body));
      } catch {
        actualJson = null;
      }
      if (JSON.stringify(actualJson) !== JSON.stringify(testCase.json)) {
        errors.push(`${label}: JSON body ${JSON.stringify(actualJson)} !== expected ${JSON.stringify(testCase.json)}`);
      }
    }
    if (testCase.rawBytes !== undefined) {
      const actualBytes = init.body instanceof Uint8Array ? [...init.body] : null;
      if (JSON.stringify(actualBytes) !== JSON.stringify([...testCase.rawBytes])) {
        errors.push(`${label}: raw body bytes mismatch`);
      }
    }
  }
}

// 4. Secret & .env check
for (const file of walkFiles(ROOT)) {
  const rel = relative(ROOT, file);
  const base = rel.split("/").pop() || "";
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
    errors.push(`Forbidden env file: ${rel}`);
    continue;
  }
  if (rel === "scripts/check-drift.mjs") continue;
  const content = readFileSync(file, "utf8");
  for (const { label, regex } of SECRET_PATTERNS) {
    if (content.match(regex)) {
      errors.push(`Possible ${label} in ${rel}`);
    }
  }
}

// 5. Optional live OpenAPI drift check
if (process.argv.includes("--live")) {
  const res = await fetch(OPENAPI_URL);
  if (!res.ok) {
    errors.push(`Live OpenAPI fetch failed: HTTP ${res.status}`);
  } else {
    const liveSpec = await res.json();
    const liveNormalized = JSON.stringify(liveSpec);
    const snapNormalized = JSON.stringify(snapshot);
    if (liveNormalized !== snapNormalized) {
      const liveOps = extractOperations(liveSpec).map((e) => e.op.operationId);
      const added = liveOps.filter((op) => !specOps.includes(op));
      const removed = specOps.filter((op) => !liveOps.includes(op));
      errors.push(
        `Live OpenAPI (${OPENAPI_URL}) drifted from openapi/openapi.json` +
          (added.length ? ` (added ops: ${added.join(", ")})` : "") +
          (removed.length ? ` (removed ops: ${removed.join(", ")})` : "") +
          ". Run `npm run generate -- --fetch` and update the SDK.",
      );
    }
  }
}

if (errors.length > 0) {
  console.error("Drift check failed:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `Drift check passed: ${specOps.length} OpenAPI operations exact-verified across 36 calls, generated types in sync, 0 secret findings${process.argv.includes("--live") ? ", live OpenAPI matches snapshot" : ""}.`,
);
