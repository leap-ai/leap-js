import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import http from "node:http";
import test from "node:test";
import {
  Leap,
  LeapError,
  LeapGenerationError,
  LeapTimeoutError,
  LeapWebhookVerificationError,
  verifyWebhookSignature,
} from "../dist/index.js";

function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const url = new URL(req.url, "http://127.0.0.1");
    await handler(req, res, url, rawBody, server.address().port);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

test("publicModels works with apiKey: null and sends no x-api-key header", async () => {
  const seenHeaders = [];
  const mock = await startMockServer((req, res, url) => {
    seenHeaders.push(req.headers);
    if (req.method === "GET" && url.pathname === "/v1/public/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "black-forest-labs/flux-2-pro" }] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/public/models/leap/product-photo%401") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "leap/product-photo@1", object: "model", input_schema: {} }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: null, baseUrl: mock.baseUrl });
    const list = await leap.publicModels.list();
    assert.equal(list.data.length, 1);
    const model = await leap.publicModels.retrieve("leap/product-photo@1");
    assert.equal(model.id, "leap/product-photo@1");
    assert.equal(seenHeaders[0]["x-api-key"], undefined);
    assert.equal(seenHeaders[1]["x-api-key"], undefined);
  } finally {
    await mock.close();
  }
});

test("authenticated endpoint without API key throws LeapError 401 before network call", async () => {
  const leap = new Leap({ apiKey: null, baseUrl: "http://127.0.0.1:1" });
  await assert.rejects(
    () => leap.credits.retrieve(),
    (err) => err instanceof LeapError && err.status === 401 && err.code === "invalid_api_key",
  );
});

test("generations.run sends UUID idempotency-key, retries 429 with same key, polls queued->succeeded, and downloads without key", async () => {
  const createKeys = [];
  let createCalls = 0;
  let pollCalls = 0;
  let downloadHeaders = null;

  const mock = await startMockServer((req, res, url, _body, port) => {
    if (req.method === "POST" && url.pathname === "/v1/generations") {
      createCalls += 1;
      createKeys.push(req.headers["idempotency-key"]);
      if (createCalls === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(
          JSON.stringify({
            error: {
              type: "rate_limit_error",
              code: "rate_limited",
              message: "Too many requests",
              param: null,
              request_id: "req_1",
            },
          }),
        );
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen_abc", object: "generation", status: "queued", output: [] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/generations/gen_abc") {
      pollCalls += 1;
      assert.equal(req.headers["prefer"], "wait=5");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "gen_abc",
          object: "generation",
          status: pollCalls === 1 ? "running" : "succeeded",
          output: pollCalls === 1 ? [] : [{ url: `http://127.0.0.1:${port}/signed/img.png` }],
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/signed/img.png") {
      downloadHeaders = req.headers;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    const gen = await leap.generations.run(
      { model: "black-forest-labs/flux-2-pro", input: { prompt: "A red fox" } },
      { pollWaitSeconds: 5 },
    );
    assert.equal(gen.status, "succeeded");
    assert.equal(createCalls, 2);
    assert.ok(createKeys[0]);
    assert.equal(createKeys[0], createKeys[1], "retry must keep identical idempotency-key");
    assert.equal(pollCalls, 2);

    const bytes = await leap.generations.downloadOutput(gen.output[0]);
    assert.deepEqual([...bytes], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(downloadHeaders["x-api-key"], undefined);
    assert.equal(downloadHeaders["authorization"], undefined);
  } finally {
    await mock.close();
  }
});

test("generations.wait succeeds when client default timeoutMs is shorter than long-poll duration", async () => {
  const mock = await startMockServer(async (req, res) => {
    assert.equal(req.headers["prefer"], "wait=1");
    await new Promise((r) => setTimeout(r, 450));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "gen_slow", object: "generation", status: "succeeded", output: [] }));
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl, timeoutMs: 150, maxRetries: 0 });
    const gen = await leap.generations.wait("gen_slow", { pollWaitSeconds: 1, timeoutMs: 20_000 });
    assert.equal(gen.status, "succeeded");
  } finally {
    await mock.close();
  }
});

test("generations.run enforces one shared deadline and throws LeapTimeoutError with generationId", async () => {
  let sawCreatePrefer = "unset";
  const mock = await startMockServer(async (req, res, url) => {
    if (req.method === "POST" && url.pathname === "/v1/generations") {
      sawCreatePrefer = req.headers["prefer"] ?? null;
      await new Promise((r) => setTimeout(r, 150));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen_shared_deadline", object: "generation", status: "running", output: [] }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/generations/gen_shared_deadline") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen_shared_deadline", object: "generation", status: "running", output: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    const start = Date.now();
    await assert.rejects(
      () =>
        leap.generations.run(
          { model: "black-forest-labs/flux-2-pro", input: { prompt: "Test" } },
          { timeoutMs: 500 },
        ),
      (err) => err instanceof LeapTimeoutError && err.generationId === "gen_shared_deadline",
    );
    const elapsed = Date.now() - start;
    assert.equal(sawCreatePrefer, null, "short run timeout should omit prefer: wait on create");
    assert.ok(elapsed < 900, `expected single ~500ms deadline, took ${elapsed}ms`);
  } finally {
    await mock.close();
  }
});

test("generations.wait caps polling rate when server ignores Prefer and respects Retry-After against deadline", async () => {
  let polls = 0;
  const mock = await startMockServer((req, res, url) => {
    if (url.pathname === "/v1/generations/gen_fast_poll") {
      polls += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "gen_fast_poll", object: "generation", status: "running", output: [] }));
      return;
    }
    if (url.pathname === "/v1/generations/gen_retry_after") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "4" });
      res.end(JSON.stringify({ error: { type: "rate_limit_error", code: "rate_limited", message: "Slow down" } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    await assert.rejects(
      () => leap.generations.wait("gen_fast_poll", { timeoutMs: 550 }),
      LeapTimeoutError,
    );
    assert.ok(polls <= 5, `expected polling floor to cap requests, saw ${polls}`);

    const start = Date.now();
    await assert.rejects(
      () => leap.generations.wait("gen_retry_after", { timeoutMs: 600 }),
      (err) => err instanceof LeapError && err.status === 429,
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 600, `expected Retry-After: 4 not to stall past 600ms deadline, took ${elapsed}ms`);
  } finally {
    await mock.close();
  }
});

test("timeout and AbortSignal apply while reading stalled response bodies", async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"partial":');
    // Intentionally leave response stream open
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl, maxRetries: 0 });

    const t0 = Date.now();
    await assert.rejects(
      () => leap.models.list({ timeoutMs: 200 }),
      (err) => err instanceof LeapError && err.type === "network_error",
    );
    assert.ok(Date.now() - t0 < 1000, "models.list should time out during stalled body");

    const t1 = Date.now();
    await assert.rejects(
      () => leap.generations.downloadOutput(`${mock.baseUrl}/file.bin`, { timeoutMs: 200 }),
      (err) => err instanceof LeapError && err.code === "timeout",
    );
    assert.ok(Date.now() - t1 < 1000, "downloadOutput should time out during stalled body");

    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("user-cancelled")), 120);
    const t2 = Date.now();
    await assert.rejects(
      () => leap.generations.downloadOutput(`${mock.baseUrl}/file.bin`, { signal: ac.signal, timeoutMs: 5000 }),
      /user-cancelled/,
    );
    assert.ok(Date.now() - t2 < 1000, "downloadOutput should abort during stalled body");
  } finally {
    await mock.close();
  }
});

test("authenticated requests refuse redirects and never leak x-api-key to redirect target", async () => {
  let redirectTargetHits = 0;
  let sourceHits = 0;

  const target = await startMockServer((req, res) => {
    redirectTargetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ leaked: req.headers["x-api-key"] ?? null }));
  });

  const source = await startMockServer((req, res) => {
    sourceHits += 1;
    res.writeHead(302, { location: `${target.baseUrl}/capture` });
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: "test_secret_never_redirect", baseUrl: source.baseUrl, maxRetries: 2 });
    await assert.rejects(
      () => leap.models.list(),
      (err) => err instanceof LeapError && err.code === "redirect_not_allowed" && err.status === 302,
    );
    assert.equal(redirectTargetHits, 0, "redirect target must never be contacted");
    assert.equal(sourceHits, 1, "redirect refusal must not retry");
  } finally {
    await source.close();
    await target.close();
  }
});

test("mixed-case Idempotency-Key header overrides generated UUID without duplication", async () => {
  let receivedKey = null;
  const mock = await startMockServer((req, res) => {
    receivedKey = req.headers["idempotency-key"];
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "gen_hdr", object: "generation", status: "queued", output: [] }));
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    await leap.generations.create(
      { model: "black-forest-labs/flux-2-pro", input: { prompt: "Hi" } },
      { headers: { "Idempotency-Key": "caller-key-123" } },
    );
    assert.equal(receivedKey, "caller-key-123");
  } finally {
    await mock.close();
  }
});

test("generations.wait throws LeapGenerationError on failed status", async () => {
  const mock = await startMockServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "gen_fail",
        object: "generation",
        status: "failed",
        error: { code: "upstream_failed", message: "Upstream timed out" },
      }),
    );
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    await assert.rejects(
      () => leap.generations.wait("gen_fail"),
      (err) => err instanceof LeapGenerationError && err.generation.id === "gen_fail",
    );
  } finally {
    await mock.close();
  }
});

test("uploads.uploadMedia performs 3-step upload with exact bytes, upload_headers, large PUT timeout, and no x-api-key on PUT", async () => {
  let putHeaders = null;
  let putBody = null;
  const mock = await startMockServer(async (req, res, url, rawBody, port) => {
    if (req.method === "POST" && url.pathname === "/v1/uploads") {
      const body = JSON.parse(rawBody.toString("utf8"));
      assert.deepEqual(body, {
        content_type: "video/mp4",
        bytes: 10,
        filename: "clip.mp4",
      });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "file_vid_1",
          object: "upload",
          content_type: "video/mp4",
          bytes: 10,
          filename: "clip.mp4",
          upload_url: `http://127.0.0.1:${port}/blob/file_vid_1`,
          upload_headers: {
            "x-api-version": "7",
            "x-vercel-blob-access": "public",
            "x-content-type": "video/mp4",
          },
        }),
      );
      return;
    }
    if (req.method === "PUT" && url.pathname === "/blob/file_vid_1") {
      await new Promise((r) => setTimeout(r, 300));
      putHeaders = req.headers;
      putBody = rawBody;
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/uploads/file_vid_1/complete") {
      assert.equal(req.headers["x-api-key"], "test_key_local");
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "file_vid_1", object: "file", content_type: "video/mp4", bytes: 10 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    // Client default timeout (150ms) is shorter than the 300ms PUT; uploadMedia gives PUT its own long default.
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl, timeoutMs: 150 });
    const file = await leap.uploads.uploadMedia(new Uint8Array(10).fill(7), {
      contentType: "video/mp4",
      filename: "clip.mp4",
    });
    assert.equal(file.id, "file_vid_1");
    assert.equal(putHeaders["x-api-key"], undefined);
    assert.equal(putHeaders["x-api-version"], "7");
    assert.equal(putHeaders["x-vercel-blob-access"], "public");
    assert.equal(putHeaders["x-content-type"], "video/mp4");
    assert.equal(putBody.length, 10);
  } finally {
    await mock.close();
  }
});

test("files.uploadImage sends raw bytes with content-type and filename query", async () => {
  const mock = await startMockServer((req, res, url, rawBody) => {
    assert.equal(req.method, "POST");
    assert.equal(url.pathname, "/v1/files");
    assert.equal(url.searchParams.get("filename"), "photo.png");
    assert.equal(req.headers["content-type"], "image/png");
    assert.equal(rawBody.length, 4);
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "file_img_1", object: "file", content_type: "image/png", bytes: 4 }));
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    const file = await leap.files.uploadImage(new Uint8Array([1, 2, 3, 4]), {
      contentType: "image/png",
      filename: "photo.png",
    });
    assert.equal(file.id, "file_img_1");
  } finally {
    await mock.close();
  }
});

test("verifyWebhookSignature verifies valid HMAC including BOM bytes and rejects tampered, stale, or NaN tolerance", async () => {
  const rawSecret = Buffer.from("super-secret-signing-key-bytes-32");
  const secret = `whsec_${rawSecret.toString("base64")}`;
  const id = "msg_123";
  const timestamp = "1700000000";
  const payload = JSON.stringify({ id: "evt_1", type: "generation.succeeded" });
  const sig = createHmac("sha256", rawSecret)
    .update(`${id}.${timestamp}.${payload}`)
    .digest("base64");

  const verified = await verifyWebhookSignature({
    payload,
    headers: {
      "Webhook-Id": id,
      "Webhook-Timestamp": timestamp,
      "Webhook-Signature": `v1,${sig}`,
    },
    secret,
    nowSeconds: 1700000050,
  });
  assert.deepEqual(verified, { id: "msg_123", timestamp: 1700000000 });

  // Raw bytes starting with UTF-8 BOM must be verified verbatim without stripping BOM
  const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(payload, "utf8")]);
  const bomSig = createHmac("sha256", rawSecret)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), bomPayload]))
    .digest("base64");
  const verifiedBom = await verifyWebhookSignature({
    payload: new Uint8Array(bomPayload),
    headers: {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${bomSig}`,
    },
    secret,
    nowSeconds: 1700000050,
  });
  assert.deepEqual(verifiedBom, { id: "msg_123", timestamp: 1700000000 });

  await assert.rejects(
    () =>
      verifyWebhookSignature({
        payload: `${payload} `,
        headers: {
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${sig}`,
        },
        secret,
        nowSeconds: 1700000050,
      }),
    LeapWebhookVerificationError,
  );

  await assert.rejects(
    () =>
      verifyWebhookSignature({
        payload,
        headers: {
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${sig}`,
        },
        secret,
        nowSeconds: 1700001000,
        toleranceSeconds: 300,
      }),
    LeapWebhookVerificationError,
  );

  await assert.rejects(
    () =>
      verifyWebhookSignature({
        payload,
        headers: {
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": `v1,${sig}`,
        },
        secret,
        nowSeconds: 1700001000,
        toleranceSeconds: Number.NaN,
      }),
    LeapWebhookVerificationError,
  );
});

test("refuses API key in simulated browser and Web Worker environments unless dangerouslyAllowBrowser is set", () => {
  const prevWindow = globalThis.window;
  globalThis.window = {};
  try {
    assert.throws(() => new Leap({ apiKey: "test_key_local" }), /browser environment/);
    assert.ok(new Leap({ apiKey: "test_key_local", dangerouslyAllowBrowser: true }));
    assert.ok(new Leap({ apiKey: null }));
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }

  class FakeWorkerGlobalScope {}
  const prevWorker = globalThis.WorkerGlobalScope;
  const prevSelf = globalThis.self;
  globalThis.WorkerGlobalScope = FakeWorkerGlobalScope;
  globalThis.self = new FakeWorkerGlobalScope();
  try {
    assert.throws(() => new Leap({ apiKey: "test_key_local" }), /browser environment/);
    assert.ok(new Leap({ apiKey: "test_key_local", dangerouslyAllowBrowser: true }));
    assert.ok(new Leap({ apiKey: null }));
  } finally {
    if (prevWorker === undefined) delete globalThis.WorkerGlobalScope;
    else globalThis.WorkerGlobalScope = prevWorker;
    if (prevSelf === undefined) delete globalThis.self;
    else globalThis.self = prevSelf;
  }
});

test("default globalThis.fetch is called with globalThis receiver (Cloudflare Workers / browser safe)", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async function strictReceiverFetch() {
    if (this !== globalThis) {
      throw new TypeError("Illegal invocation: function called with incorrect this reference");
    }
    called = true;
    return new Response(JSON.stringify({ object: "list", data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const leap = new Leap({ apiKey: null, baseUrl: "https://api.example.test" });
    const list = await leap.publicModels.list();
    assert.equal(called, true);
    assert.deepEqual(list.data, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("40 concurrent stalled waits all throw LeapTimeoutError with generationId", async () => {
  const mock = await startMockServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    // Intentionally stall without ending the response
  });
  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        leap.generations.wait(`gen_conc_${i}`, { timeoutMs: 100 + i * 7 }),
      ),
    );
    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      assert.equal(r.status, "rejected");
      assert.ok(
        r.reason instanceof LeapTimeoutError,
        `wait ${i} threw ${r.reason?.name}: ${r.reason?.message} instead of LeapTimeoutError`,
      );
      assert.equal(r.reason.generationId, `gen_conc_${i}`);
    }
  } finally {
    await mock.close();
  }
});

test("generations.run enforces deadline while creating and exposes idempotencyKey on LeapTimeoutError", async () => {
  let mode = "hang";
  let attempts = 0;
  const mock = await startMockServer(async (req, res, url) => {
    if (req.method === "POST" && url.pathname === "/v1/generations") {
      attempts += 1;
      if (mode === "hang") {
        // Never respond
        return;
      }
      if (attempts === 1) {
        await new Promise((r) => setTimeout(r, 200));
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", code: "internal_error", message: "Busy" } }));
        return;
      }
      // Second attempt hangs
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const leap = new Leap({ apiKey: "test_key_local", baseUrl: mock.baseUrl });

    // Scenario 1: immediate hang during create
    mode = "hang";
    attempts = 0;
    const t0 = Date.now();
    await assert.rejects(
      () =>
        leap.generations.run(
          { model: "black-forest-labs/flux-2-pro", input: { prompt: "hang" } },
          { timeoutMs: 400, idempotencyKey: "idem-hang-1" },
        ),
      (err) =>
        err instanceof LeapTimeoutError &&
        err.generationId === null &&
        err.idempotencyKey === "idem-hang-1",
    );
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 < 850, `hanging create exceeded deadline: ${elapsed1}ms`);
    assert.equal(attempts, 1);

    // Scenario 2: 503 after 200ms then retry hangs under 750ms total deadline
    mode = "503-then-hang";
    attempts = 0;
    const t1 = Date.now();
    await assert.rejects(
      () =>
        leap.generations.run(
          { model: "black-forest-labs/flux-2-pro", input: { prompt: "retry-hang" } },
          { timeoutMs: 750, idempotencyKey: "idem-retry-2" },
        ),
      (err) =>
        err instanceof LeapTimeoutError &&
        err.generationId === null &&
        err.idempotencyKey === "idem-retry-2",
    );
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 1150, `503 + hanging retry exceeded deadline: ${elapsed2}ms`);
    assert.equal(attempts, 2);
  } finally {
    await mock.close();
  }
});
