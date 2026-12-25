import type { components, operations } from "./generated/schema.js";
import {
  LeapError,
  LeapGenerationError,
  LeapTimeoutError,
  parseLeapErrorResponse,
} from "./errors.js";
import { verifyWebhookSignature, type VerifyWebhookOptions } from "./webhooks.js";

export const DEFAULT_BASE_URL = "https://api.tryleap.ai";
export const SDK_VERSION = "2.0.2";

const MAX_RETRY_AFTER_MS = 60_000;
const MIN_POLL_INTERVAL_MS = 200;
const MIN_UPLOAD_PUT_TIMEOUT_MS = 300_000;
const MAX_UPLOAD_PUT_TIMEOUT_MS = 3_600_000;
const LONG_POLL_BUFFER_MS = 15_000;

/** Every OpenAPI operationId implemented by this client (checked by `npm run check:drift`). */
export const COVERED_OPERATIONS = [
  "cancelGeneration",
  "completeUpload",
  "createBatch",
  "createCharacter",
  "createGeneration",
  "createQuote",
  "createUpload",
  "createWebhookEndpoint",
  "deleteCharacter",
  "deleteFile",
  "deleteWebhookEndpoint",
  "keepGenerationOutput",
  "listCharacters",
  "listEventDeliveries",
  "listEvents",
  "listGenerations",
  "listModels",
  "listPublicModels",
  "listWebhookEndpoints",
  "redeliverEvent",
  "retrieveBatch",
  "retrieveCharacter",
  "retrieveCredits",
  "retrieveDefaultWebhookSecret",
  "retrieveEvent",
  "retrieveFile",
  "retrieveGeneration",
  "retrieveModel",
  "retrievePublicModel",
  "retrieveWebhookEndpoint",
  "rotateWebhookSecret",
  "testWebhookEndpoint",
  "updateCharacter",
  "uploadFile",
  "updateWebhookEndpoint",
] as const;

export type Schemas = components["schemas"];
export type Generation = Schemas["Generation"];
export type GenerationRequest = Schemas["GenerationRequest"];
export type GenerationList = Schemas["GenerationList"];
export type Batch = Schemas["Batch"];
export type BatchCreateRequest = operations["createBatch"]["requestBody"]["content"]["application/json"];
export type Quote = Schemas["Quote"];
export type Model = Schemas["Model"];
export type ModelList = Schemas["ModelList"];
export type ModelWithSchema = Schemas["ModelWithSchema"];
export type LeapFile = Schemas["File"];
export type DeletedFile = Schemas["DeletedFile"];
export type Upload = Schemas["Upload"];
export type UploadRequest = Schemas["UploadRequest"];
export type UploadCompleteRequest = NonNullable<
  operations["completeUpload"]["requestBody"]
>["content"]["application/json"];
export type Character = Schemas["Character"];
export type CharacterList = Schemas["CharacterList"];
export type CharacterRequest = Schemas["CharacterRequest"];
export type CharacterUpdate = Schemas["CharacterUpdate"];
export type DeletedCharacter = Schemas["DeletedCharacter"];
export type Credits = Schemas["Credits"];
export type WebhookEndpoint = Schemas["WebhookEndpoint"];
export type WebhookEndpointWithSecret = Schemas["WebhookEndpointWithSecret"];
export type WebhookEndpointList = Schemas["WebhookEndpointList"];
export type WebhookEndpointRequest = Schemas["WebhookEndpointRequest"];
export type WebhookEndpointUpdate = Schemas["WebhookEndpointUpdate"];
export type DeletedWebhookEndpoint = Schemas["DeletedWebhookEndpoint"];
export type WebhookSecret = Schemas["WebhookSecret"];
export type WebhookDelivery = Schemas["WebhookDelivery"];
export type WebhookDeliveryList = Schemas["WebhookDeliveryList"];
export type Event = Schemas["Event"];
export type EventList = Schemas["EventList"];
export type EventRedeliverRequest = NonNullable<
  operations["redeliverEvent"]["requestBody"]
>["content"]["application/json"];

export type ImageContentType = "image/png" | "image/jpeg" | "image/webp";
export type MediaContentType = UploadRequest["content_type"];

type WithNumericLimit<Q> = Q extends undefined
  ? undefined
  : Q extends { limit?: string }
    ? Omit<Q, "limit"> & { limit?: string | number }
    : Q;

export interface LeapClientOptions {
  /** Leap API key (`leap_...`). Defaults to `process.env.LEAP_API_KEY`. Pass `null` for unauthenticated public model discovery only. */
  apiKey?: string | null;
  /** API base URL (default: `https://api.tryleap.ai`). */
  baseUrl?: string;
  /** Custom `fetch` implementation. */
  fetch?: typeof globalThis.fetch;
  /** Maximum automatic retries on HTTP 429 and 5xx (default: 2). */
  maxRetries?: number;
  /** Default per-request timeout in ms (default: 75000, above max 60s `prefer: wait`). */
  timeoutMs?: number;
  /** Must be set to `true` to allow passing an API key in a browser context. Never expose production keys in client bundles. */
  dangerouslyAllowBrowser?: boolean;
  /** Optional custom user-agent suffix. */
  userAgent?: string;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface CreateGenerationOptions extends RequestOptions {
  /** Idempotency key sent as `idempotency-key`. A fresh UUID is generated automatically when omitted. */
  idempotencyKey?: string;
  /** Long-poll seconds (`prefer: wait=N`, 1..60) for fast models such as images or speech. */
  waitSeconds?: number;
}

export interface WaitGenerationOptions extends RequestOptions {
  /** Seconds per long-poll call (`prefer: wait=N`, default 60). */
  pollWaitSeconds?: number;
  /** Overall wait timeout in ms (default 600000 = 10 minutes). */
  timeoutMs?: number;
  /** If true (default), throws `LeapGenerationError` when status is `failed` or `canceled`. */
  throwOnFailure?: boolean;
}

const FINAL_STATUSES = new Set(["succeeded", "failed", "canceled"]);

class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
    this.name = "RequestTimeoutError";
  }
}

class DeadlineExceededError extends Error {
  readonly idempotencyKey: string | null;
  constructor(idempotencyKey: string | null) {
    super("Request deadline exceeded");
    this.name = "DeadlineExceededError";
    this.idempotencyKey = idempotencyKey;
  }
}

function splitModelId(idOrCreator: string, name?: string): [string, string] {
  if (name !== undefined) {
    if (!idOrCreator || !name) {
      throw new Error("Both creator and name are required.");
    }
    return [idOrCreator, name];
  }
  const slash = idOrCreator.indexOf("/");
  if (slash <= 0 || slash === idOrCreator.length - 1 || idOrCreator.indexOf("/", slash + 1) !== -1) {
    throw new Error(
      `Invalid model ID "${idOrCreator}". Expected "creator/name" (for example "black-forest-labs/flux-2-pro" or "leap/product-photo@1").`,
    );
  }
  return [idOrCreator.slice(0, slash), idOrCreator.slice(slash + 1)];
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function clampWaitSeconds(seconds: number): number {
  return Math.max(1, Math.min(60, Math.floor(seconds)));
}

function mergeHeaders(
  ...sources: Array<Record<string, string> | undefined>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      merged[key.toLowerCase()] = value;
    }
  }
  return merged;
}

function buildQuery(params?: Record<string, string | number | boolean | undefined>): string {
  if (!params) return "";
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status >= 500;
}

function readEnvApiKey(): string | null {
  if (typeof process !== "undefined" && process.env && typeof process.env.LEAP_API_KEY === "string") {
    return process.env.LEAP_API_KEY || null;
  }
  return null;
}

function isBrowserRuntime(): boolean {
  if (typeof globalThis === "undefined") return false;
  const g = globalThis as {
    window?: unknown;
    document?: unknown;
    WorkerGlobalScope?: unknown;
    self?: unknown;
  };
  if (typeof g.window !== "undefined" || typeof g.document !== "undefined") {
    return true;
  }
  if (
    typeof g.WorkerGlobalScope === "function" &&
    typeof g.self !== "undefined" &&
    g.self instanceof (g.WorkerGlobalScope as new (...args: unknown[]) => unknown)
  ) {
    return true;
  }
  return false;
}

function toUint8Array(input: Uint8Array | ArrayBuffer | Blob): Promise<Uint8Array> | Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return input.arrayBuffer().then((ab) => new Uint8Array(ab));
}

export class Leap {
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly maxRetries: number;
  private readonly defaultTimeoutMs: number;
  private readonly userAgent: string;

  constructor(options: LeapClientOptions = {}) {
    const resolvedKey = options.apiKey === undefined ? readEnvApiKey() : options.apiKey;
    if (resolvedKey && isBrowserRuntime() && !options.dangerouslyAllowBrowser) {
      throw new Error(
        "Refusing to use a Leap API key in a browser environment. Keep LEAP_API_KEY on the server, or pass dangerouslyAllowBrowser: true only in a local development tool.",
      );
    }

    this.apiKey = resolvedKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (options.fetch !== undefined) {
      if (typeof options.fetch !== "function") {
        throw new Error("Custom fetch option must be a function.");
      }
      this.fetchImpl = options.fetch;
    } else {
      if (typeof globalThis.fetch !== "function") {
        throw new Error("Global fetch is not available. Pass a custom fetch implementation in LeapClientOptions.");
      }
      // Call globalThis.fetch unbound from `this` so Cloudflare Workers and browsers do not throw Illegal invocation.
      this.fetchImpl = (input, init) => globalThis.fetch(input, init);
    }
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.defaultTimeoutMs = options.timeoutMs ?? 75_000;
    this.userAgent = options.userAgent
      ? `@leap-ai/sdk/${SDK_VERSION} ${options.userAgent}`
      : `@leap-ai/sdk/${SDK_VERSION}`;
  }

  /** Unauthenticated public model catalog (`GET /v1/public/models`). */
  readonly publicModels = {
    list: (options?: RequestOptions): Promise<ModelList> =>
      this.request<ModelList>("GET", "/v1/public/models", { auth: false, options }),

    retrieve: (idOrCreator: string, name?: string, options?: RequestOptions): Promise<ModelWithSchema> => {
      const [creator, modelName] = splitModelId(idOrCreator, name);
      return this.request<ModelWithSchema>(
        "GET",
        `/v1/public/models/${encodeSegment(creator)}/${encodeSegment(modelName)}`,
        { auth: false, options },
      );
    },
  };

  /** Authenticated model catalog (`GET /v1/models`). */
  readonly models = {
    list: (options?: RequestOptions): Promise<ModelList> =>
      this.request<ModelList>("GET", "/v1/models", { auth: true, options }),

    retrieve: (idOrCreator: string, name?: string, options?: RequestOptions): Promise<ModelWithSchema> => {
      const [creator, modelName] = splitModelId(idOrCreator, name);
      return this.request<ModelWithSchema>(
        "GET",
        `/v1/models/${encodeSegment(creator)}/${encodeSegment(modelName)}`,
        { auth: true, options },
      );
    },
  };

  /** Price quotes (`POST /v1/quotes`). */
  readonly quotes = {
    create: (body: GenerationRequest, options?: RequestOptions): Promise<Quote> =>
      this.request<Quote>("POST", "/v1/quotes", { auth: true, json: body, options }),
  };

  /** Generations (`POST/GET /v1/generations`, cancel, keepOutput, wait, run, downloadOutput). */
  readonly generations = {
    create: (body: GenerationRequest, options?: CreateGenerationOptions): Promise<Generation> => {
      const headers = mergeHeaders(
        { "idempotency-key": options?.idempotencyKey ?? crypto.randomUUID() },
        options?.headers,
        options?.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : undefined,
      );
      let effectiveTimeoutMs = options?.timeoutMs;
      if (options?.waitSeconds !== undefined) {
        const clamped = clampWaitSeconds(options.waitSeconds);
        headers["prefer"] = `wait=${clamped}`;
        if (effectiveTimeoutMs === undefined) {
          effectiveTimeoutMs = Math.max(this.defaultTimeoutMs, clamped * 1000 + LONG_POLL_BUFFER_MS);
        }
      }
      return this.request<Generation>("POST", "/v1/generations", {
        auth: true,
        json: body,
        headers,
        idempotent: true,
        options: effectiveTimeoutMs !== undefined ? { ...options, timeoutMs: effectiveTimeoutMs } : options,
      });
    },

    retrieve: (
      id: string,
      options?: RequestOptions & { waitSeconds?: number },
    ): Promise<Generation> => {
      const headers = mergeHeaders(options?.headers);
      let effectiveTimeoutMs = options?.timeoutMs;
      if (options?.waitSeconds !== undefined) {
        const clamped = clampWaitSeconds(options.waitSeconds);
        headers["prefer"] = `wait=${clamped}`;
        if (effectiveTimeoutMs === undefined) {
          effectiveTimeoutMs = Math.max(this.defaultTimeoutMs, clamped * 1000 + LONG_POLL_BUFFER_MS);
        }
      }
      return this.request<Generation>("GET", `/v1/generations/${encodeSegment(id)}`, {
        auth: true,
        headers,
        options: effectiveTimeoutMs !== undefined ? { ...options, timeoutMs: effectiveTimeoutMs } : options,
      });
    },

    list: (
      query?: WithNumericLimit<operations["listGenerations"]["parameters"]["query"]>,
      options?: RequestOptions,
    ): Promise<GenerationList> =>
      this.request<GenerationList>(
        "GET",
        `/v1/generations${buildQuery(query as Record<string, string | number | undefined>)}`,
        { auth: true, options },
      ),

    cancel: (id: string, options?: RequestOptions): Promise<Generation> =>
      this.request<Generation>("POST", `/v1/generations/${encodeSegment(id)}/cancel`, {
        auth: true,
        options,
      }),

    keepOutput: (id: string, index = 0, options?: RequestOptions): Promise<LeapFile> =>
      this.request<LeapFile>(
        "POST",
        `/v1/generations/${encodeSegment(id)}/outputs/${encodeSegment(String(index))}/file`,
        { auth: true, options },
      ),

    wait: async (id: string, options?: WaitGenerationOptions): Promise<Generation> => {
      const timeoutMs = options?.timeoutMs ?? 600_000;
      return this.waitUntilDeadline(id, Date.now() + timeoutMs, timeoutMs, options);
    },

    run: async (
      body: GenerationRequest,
      options?: CreateGenerationOptions & WaitGenerationOptions,
    ): Promise<Generation> => {
      const totalTimeoutMs = options?.timeoutMs ?? 600_000;
      const mergedCallerHeaders = mergeHeaders(options?.headers);
      const idempotencyKey =
        options?.idempotencyKey ?? mergedCallerHeaders["idempotency-key"] ?? crypto.randomUUID();

      if (totalTimeoutMs <= 0) {
        throw new LeapTimeoutError(null, totalTimeoutMs, idempotencyKey);
      }
      const deadline = Date.now() + totalTimeoutMs;
      const requestedWait = options?.waitSeconds ?? 60;
      const createWaitSeconds =
        totalTimeoutMs >= 2000
          ? clampWaitSeconds(Math.min(requestedWait, Math.floor((totalTimeoutMs - 1000) / 1000)))
          : undefined;
      const longPollCreateMs =
        createWaitSeconds !== undefined
          ? createWaitSeconds * 1000 + LONG_POLL_BUFFER_MS
          : Math.max(15_000, this.defaultTimeoutMs);
      const createTimeoutMs = Math.min(totalTimeoutMs, longPollCreateMs);

      const headers = mergeHeaders(
        options?.headers,
        { "idempotency-key": idempotencyKey },
        createWaitSeconds !== undefined ? { prefer: `wait=${createWaitSeconds}` } : undefined,
      );

      let created: Generation;
      try {
        created = await this.request<Generation>("POST", "/v1/generations", {
          auth: true,
          json: body,
          headers,
          idempotent: true,
          options: {
            signal: options?.signal,
            headers: options?.headers,
            timeoutMs: createTimeoutMs,
          },
          deadlineMs: deadline,
        });
      } catch (err) {
        if (err instanceof DeadlineExceededError) {
          throw new LeapTimeoutError(null, totalTimeoutMs, idempotencyKey);
        }
        throw err;
      }

      if (FINAL_STATUSES.has(created.status)) {
        if ((options?.throwOnFailure ?? true) && created.status !== "succeeded") {
          throw new LeapGenerationError(created);
        }
        return created;
      }

      return this.waitUntilDeadline(created.id, deadline, totalTimeoutMs, options, idempotencyKey);
    },

    /** Download a signed output URL without sending Leap API credentials. */
    downloadOutput: async (
      outputOrUrl: string | { url: string },
      options?: Pick<RequestOptions, "signal" | "timeoutMs">,
    ): Promise<Uint8Array> => {
      const url = typeof outputOrUrl === "string" ? outputOrUrl : outputOrUrl.url;
      try {
        return await this.fetchWithTimeout(
          url,
          { method: "GET" },
          options?.timeoutMs ?? this.defaultTimeoutMs,
          async (res) => {
            if (!res.ok) {
              void res.body?.cancel().catch(() => {});
              throw new LeapError({
                status: res.status,
                message: `Failed to download output: HTTP ${res.status}.`,
              });
            }
            return new Uint8Array(await res.arrayBuffer());
          },
          options?.signal,
        );
      } catch (err) {
        if (err instanceof RequestTimeoutError) {
          throw new LeapError({
            status: 0,
            type: "network_error",
            code: "timeout",
            message: err.message,
          });
        }
        throw err;
      }
    },
  };

  /** Batches (`POST/GET /v1/batches`). */
  readonly batches = {
    create: (
      body: BatchCreateRequest,
      options?: RequestOptions & { idempotencyKey?: string },
    ): Promise<Batch> => {
      const headers = mergeHeaders(
        { "idempotency-key": options?.idempotencyKey ?? crypto.randomUUID() },
        options?.headers,
        options?.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : undefined,
      );
      return this.request<Batch>("POST", "/v1/batches", {
        auth: true,
        json: body,
        headers,
        idempotent: true,
        options,
      });
    },

    retrieve: (
      id: string,
      options?: RequestOptions & { waitSeconds?: number },
    ): Promise<Batch> => {
      const headers = mergeHeaders(options?.headers);
      let effectiveTimeoutMs = options?.timeoutMs;
      if (options?.waitSeconds !== undefined) {
        const clamped = clampWaitSeconds(options.waitSeconds);
        headers["prefer"] = `wait=${clamped}`;
        if (effectiveTimeoutMs === undefined) {
          effectiveTimeoutMs = Math.max(this.defaultTimeoutMs, clamped * 1000 + LONG_POLL_BUFFER_MS);
        }
      }
      return this.request<Batch>("GET", `/v1/batches/${encodeSegment(id)}`, {
        auth: true,
        headers,
        options: effectiveTimeoutMs !== undefined ? { ...options, timeoutMs: effectiveTimeoutMs } : options,
      });
    },
  };

  /** Image files (`POST/GET/DELETE /v1/files`). */
  readonly files = {
    uploadImage: async (
      bytes: Uint8Array | ArrayBuffer | Blob,
      params: { contentType: ImageContentType; filename?: string },
      options?: RequestOptions,
    ): Promise<LeapFile> => {
      const payload = await toUint8Array(bytes);
      const qs = buildQuery({ filename: params.filename });
      return this.request<LeapFile>("POST", `/v1/files${qs}`, {
        auth: true,
        rawBody: payload,
        headers: mergeHeaders(options?.headers, { "content-type": params.contentType }),
        options,
      });
    },

    retrieve: (id: string, options?: RequestOptions): Promise<LeapFile> =>
      this.request<LeapFile>("GET", `/v1/files/${encodeSegment(id)}`, { auth: true, options }),

    delete: (id: string, options?: RequestOptions): Promise<DeletedFile> =>
      this.request<DeletedFile>("DELETE", `/v1/files/${encodeSegment(id)}`, { auth: true, options }),
  };

  /** 3-step signed uploads for video and audio (`POST /v1/uploads` -> `PUT` -> `complete`). */
  readonly uploads = {
    create: (body: UploadRequest, options?: RequestOptions): Promise<Upload> =>
      this.request<Upload>("POST", "/v1/uploads", { auth: true, json: body, options }),

    complete: (
      id: string,
      body: UploadCompleteRequest = {},
      options?: RequestOptions,
    ): Promise<LeapFile> =>
      this.request<LeapFile>("POST", `/v1/uploads/${encodeSegment(id)}/complete`, {
        auth: true,
        json: body,
        options,
      }),

    /** Complete all 3 steps: reserve slot, PUT raw bytes with exact upload_headers (no API key), and finalize. */
    uploadMedia: async (
      bytes: Uint8Array | ArrayBuffer | Blob,
      params: { contentType: MediaContentType; filename?: string },
      options?: RequestOptions,
    ): Promise<LeapFile> => {
      const payload = await toUint8Array(bytes);
      const slot = await this.uploads.create(
        {
          content_type: params.contentType,
          bytes: payload.byteLength,
          ...(params.filename ? { filename: params.filename } : {}),
        },
        options,
      );

      // Step 2: PUT directly to upload_url with exact upload_headers and NO Leap API key.
      // Default timeout scales with payload size (minimum 5 min, up to the 1-hour signed URL lifetime).
      const putTimeoutMs =
        options?.timeoutMs ??
        Math.min(
          MAX_UPLOAD_PUT_TIMEOUT_MS,
          Math.max(
            MIN_UPLOAD_PUT_TIMEOUT_MS,
            this.defaultTimeoutMs,
            Math.ceil(payload.byteLength / 250_000) * 1000 + 60_000,
          ),
        );

      try {
        await this.fetchWithTimeout(
          slot.upload_url,
          {
            method: "PUT",
            headers: slot.upload_headers,
            body: payload as BodyInit,
          },
          putTimeoutMs,
          async (putRes) => {
            if (!putRes.ok) {
              void putRes.body?.cancel().catch(() => {});
              throw new LeapError({
                status: putRes.status,
                message: `Signed media upload PUT failed with HTTP ${putRes.status}.`,
              });
            }
            await putRes.arrayBuffer();
          },
          options?.signal,
        );
      } catch (err) {
        if (err instanceof RequestTimeoutError) {
          throw new LeapError({
            status: 0,
            type: "network_error",
            code: "timeout",
            message: err.message,
          });
        }
        throw err;
      }

      // Step 3: Complete upload to obtain the usable file_... ID.
      return this.uploads.complete(
        slot.id,
        params.filename ? { filename: params.filename } : {},
        options,
      );
    },
  };

  /** Characters (`/v1/characters`). */
  readonly characters = {
    list: (
      query?: WithNumericLimit<operations["listCharacters"]["parameters"]["query"]>,
      options?: RequestOptions,
    ): Promise<CharacterList> =>
      this.request<CharacterList>(
        "GET",
        `/v1/characters${buildQuery(query as Record<string, string | number | undefined>)}`,
        { auth: true, options },
      ),

    create: (body: CharacterRequest, options?: RequestOptions): Promise<Character> =>
      this.request<Character>("POST", "/v1/characters", { auth: true, json: body, options }),

    retrieve: (id: string, options?: RequestOptions): Promise<Character> =>
      this.request<Character>("GET", `/v1/characters/${encodeSegment(id)}`, { auth: true, options }),

    update: (id: string, body: CharacterUpdate, options?: RequestOptions): Promise<Character> =>
      this.request<Character>("PATCH", `/v1/characters/${encodeSegment(id)}`, {
        auth: true,
        json: body,
        options,
      }),

    delete: (id: string, options?: RequestOptions): Promise<DeletedCharacter> =>
      this.request<DeletedCharacter>("DELETE", `/v1/characters/${encodeSegment(id)}`, {
        auth: true,
        options,
      }),
  };

  /** Workspace balance (`GET /v1/credits`). */
  readonly credits = {
    retrieve: (options?: RequestOptions): Promise<Credits> =>
      this.request<Credits>("GET", "/v1/credits", { auth: true, options }),
  };

  /** Webhooks, endpoints, events, and Standard Webhooks signature verification. */
  readonly webhooks = {
    retrieveDefaultSecret: (options?: RequestOptions): Promise<WebhookSecret> =>
      this.request<WebhookSecret>("GET", "/v1/webhooks/default/secret", { auth: true, options }),

    verifySignature: (options: VerifyWebhookOptions) => verifyWebhookSignature(options),

    endpoints: {
      list: (
        query?: WithNumericLimit<operations["listWebhookEndpoints"]["parameters"]["query"]>,
        options?: RequestOptions,
      ): Promise<WebhookEndpointList> =>
        this.request<WebhookEndpointList>(
          "GET",
          `/v1/webhook_endpoints${buildQuery(query as Record<string, string | number | undefined>)}`,
          { auth: true, options },
        ),

      create: (
        body: WebhookEndpointRequest,
        options?: RequestOptions,
      ): Promise<WebhookEndpointWithSecret> =>
        this.request<WebhookEndpointWithSecret>("POST", "/v1/webhook_endpoints", {
          auth: true,
          json: body,
          options,
        }),

      retrieve: (id: string, options?: RequestOptions): Promise<WebhookEndpoint> =>
        this.request<WebhookEndpoint>("GET", `/v1/webhook_endpoints/${encodeSegment(id)}`, {
          auth: true,
          options,
        }),

      update: (
        id: string,
        body: WebhookEndpointUpdate,
        options?: RequestOptions,
      ): Promise<WebhookEndpoint> =>
        this.request<WebhookEndpoint>("PATCH", `/v1/webhook_endpoints/${encodeSegment(id)}`, {
          auth: true,
          json: body,
          options,
        }),

      delete: (id: string, options?: RequestOptions): Promise<DeletedWebhookEndpoint> =>
        this.request<DeletedWebhookEndpoint>("DELETE", `/v1/webhook_endpoints/${encodeSegment(id)}`, {
          auth: true,
          options,
        }),

      rotateSecret: (id: string, options?: RequestOptions): Promise<WebhookEndpointWithSecret> =>
        this.request<WebhookEndpointWithSecret>(
          "POST",
          `/v1/webhook_endpoints/${encodeSegment(id)}/rotate_secret`,
          { auth: true, options },
        ),

      test: (id: string, options?: RequestOptions): Promise<WebhookDelivery> =>
        this.request<WebhookDelivery>("POST", `/v1/webhook_endpoints/${encodeSegment(id)}/test`, {
          auth: true,
          options,
        }),
    },

    events: {
      list: (
        query?: WithNumericLimit<operations["listEvents"]["parameters"]["query"]>,
        options?: RequestOptions,
      ): Promise<EventList> =>
        this.request<EventList>(
          "GET",
          `/v1/events${buildQuery(query as Record<string, string | number | undefined>)}`,
          { auth: true, options },
        ),

      retrieve: (id: string, options?: RequestOptions): Promise<Event> =>
        this.request<Event>("GET", `/v1/events/${encodeSegment(id)}`, { auth: true, options }),

      listDeliveries: (
        id: string,
        query?: WithNumericLimit<operations["listEventDeliveries"]["parameters"]["query"]>,
        options?: RequestOptions,
      ): Promise<WebhookDeliveryList> =>
        this.request<WebhookDeliveryList>(
          "GET",
          `/v1/events/${encodeSegment(id)}/deliveries${buildQuery(query as Record<string, string | number | undefined>)}`,
          { auth: true, options },
        ),

      redeliver: (
        id: string,
        body: EventRedeliverRequest = {},
        options?: RequestOptions,
      ): Promise<WebhookDeliveryList> =>
        this.request<WebhookDeliveryList>("POST", `/v1/events/${encodeSegment(id)}/redeliver`, {
          auth: true,
          json: body,
          options,
        }),
    },
  };

  private async waitUntilDeadline(
    id: string,
    deadline: number,
    totalTimeoutMs: number,
    options?: WaitGenerationOptions,
    idempotencyKey?: string | null,
  ): Promise<Generation> {
    const pollWaitSeconds = clampWaitSeconds(options?.pollWaitSeconds ?? 60);
    const throwOnFailure = options?.throwOnFailure ?? true;

    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new LeapTimeoutError(id, totalTimeoutMs, idempotencyKey);
      }

      const waitThisCall =
        remainingMs >= 2000
          ? clampWaitSeconds(Math.min(pollWaitSeconds, Math.floor((remainingMs - 1000) / 1000)))
          : remainingMs >= 1000
            ? 1
            : undefined;

      const longPollWindowMs =
        waitThisCall !== undefined ? waitThisCall * 1000 + LONG_POLL_BUFFER_MS : remainingMs;
      const pollTimeoutMs =
        waitThisCall !== undefined && remainingMs >= longPollWindowMs
          ? longPollWindowMs
          : remainingMs;

      const headers = mergeHeaders(
        options?.headers,
        waitThisCall !== undefined ? { prefer: `wait=${waitThisCall}` } : undefined,
      );

      const pollStart = Date.now();
      let gen: Generation;
      try {
        gen = await this.request<Generation>("GET", `/v1/generations/${encodeSegment(id)}`, {
          auth: true,
          headers,
          options: {
            signal: options?.signal,
            headers: options?.headers,
            timeoutMs: pollTimeoutMs,
          },
          deadlineMs: deadline,
        });
      } catch (err) {
        if (options?.signal?.aborted) {
          throw err;
        }
        if (err instanceof DeadlineExceededError) {
          throw new LeapTimeoutError(id, totalTimeoutMs, idempotencyKey);
        }
        throw err;
      }

      if (FINAL_STATUSES.has(gen.status)) {
        if (throwOnFailure && gen.status !== "succeeded") {
          throw new LeapGenerationError(gen);
        }
        return gen;
      }

      const elapsed = Date.now() - pollStart;
      const leftAfter = deadline - Date.now();
      if (leftAfter <= 0) {
        throw new LeapTimeoutError(id, totalTimeoutMs, idempotencyKey);
      }
      if (elapsed < MIN_POLL_INTERVAL_MS) {
        const sleepMs = Math.min(MIN_POLL_INTERVAL_MS - elapsed, leftAfter);
        await sleep(sleepMs, options?.signal);
        if (sleepMs >= leftAfter) {
          throw new LeapTimeoutError(id, totalTimeoutMs, idempotencyKey);
        }
      }
    }
  }

  /** Low-level authenticated or public HTTP request helper. */
  async request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    params: {
      auth: boolean;
      json?: unknown;
      rawBody?: Uint8Array;
      headers?: Record<string, string>;
      idempotent?: boolean;
      options?: RequestOptions;
      deadlineMs?: number;
    },
  ): Promise<T> {
    const headers = mergeHeaders(
      {
        accept: "application/json",
        "user-agent": this.userAgent,
      },
      params.options?.headers,
      params.headers,
    );
    const idempotencyKey = headers["idempotency-key"] ?? null;

    if (params.auth) {
      if (!this.apiKey) {
        throw new LeapError({
          status: 401,
          type: "authentication_error",
          code: "invalid_api_key",
          idempotencyKey,
          message:
            "Missing Leap API key. Set LEAP_API_KEY or pass { apiKey } to new Leap(). Get a key at https://app.tryleap.ai/go/api.",
        });
      }
      headers["x-api-key"] = this.apiKey;
    }

    let body: BodyInit | undefined;
    if (params.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(params.json);
    } else if (params.rawBody !== undefined) {
      body = params.rawBody as BodyInit;
    }

    const canRetry = method === "GET" || Boolean(params.idempotent);
    const maxAttempts = canRetry ? this.maxRetries + 1 : 1;
    const baseTimeoutMs = params.options?.timeoutMs ?? this.defaultTimeoutMs;
    const url = `${this.baseUrl}${path}`;

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingForDeadline =
        params.deadlineMs !== undefined ? params.deadlineMs - Date.now() : undefined;
      if (remainingForDeadline !== undefined && remainingForDeadline <= 0) {
        throw new DeadlineExceededError(idempotencyKey);
      }

      // Whether the overall deadline (not a shorter per-request cap) determines this attempt's timeout.
      const cappedByDeadline =
        remainingForDeadline !== undefined && remainingForDeadline <= baseTimeoutMs;
      const attemptTimeoutMs = cappedByDeadline
        ? Math.max(1, remainingForDeadline)
        : baseTimeoutMs;

      try {
        const result = await this.fetchWithTimeout(
          url,
          {
            method,
            headers,
            body,
            redirect: params.auth ? "manual" : "follow",
          },
          attemptTimeoutMs,
          async (res) => {
            if (
              params.auth &&
              (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
            ) {
              void res.body?.cancel().catch(() => {});
              throw new LeapError({
                status: res.status || 302,
                type: "api_error",
                code: "redirect_not_allowed",
                idempotencyKey,
                message: `Refused to follow HTTP ${res.status || 302} redirect on an authenticated Leap API request.`,
              });
            }
            const text = await res.text();
            return {
              ok: res.ok,
              status: res.status,
              retryAfter: res.headers.get("retry-after"),
              text,
            };
          },
          params.options?.signal,
        );

        let parsed: unknown = null;
        if (result.text) {
          try {
            parsed = JSON.parse(result.text);
          } catch {
            parsed = result.text;
          }
        }

        if (result.ok) {
          return parsed as T;
        }

        const err = parseLeapErrorResponse(
          result.status,
          parsed,
          result.retryAfter,
          idempotencyKey,
        );
        if (attempt < maxAttempts && isRetryableStatus(result.status)) {
          const delayMs =
            err.retryAfterSeconds !== null
              ? Math.min(MAX_RETRY_AFTER_MS, err.retryAfterSeconds * 1000)
              : Math.min(4000, 300 * 2 ** (attempt - 1));
          if (
            (params.deadlineMs !== undefined && Date.now() + delayMs >= params.deadlineMs) ||
            (params.options?.timeoutMs !== undefined && delayMs >= params.options.timeoutMs)
          ) {
            throw err;
          }
          await sleep(delayMs, params.options?.signal);
          continue;
        }
        throw err;
      } catch (err) {
        if (err instanceof LeapError || err instanceof DeadlineExceededError) throw err;
        if (params.options?.signal?.aborted) throw err;
        if (err instanceof RequestTimeoutError && cappedByDeadline) {
          // Do not check Date.now() >= deadline: Node timers can fire 1ms early under concurrency.
          throw new DeadlineExceededError(idempotencyKey);
        }
        lastError = err;
        if (attempt < maxAttempts) {
          const delayMs = Math.min(4000, 300 * 2 ** (attempt - 1));
          if (params.deadlineMs !== undefined && Date.now() + delayMs >= params.deadlineMs) {
            throw new DeadlineExceededError(idempotencyKey);
          }
          await sleep(delayMs, params.options?.signal);
          continue;
        }
      }
    }

    const isTimeout = lastError instanceof RequestTimeoutError;
    throw new LeapError({
      status: 0,
      type: "network_error",
      code: isTimeout ? "timeout" : "network_error",
      idempotencyKey,
      message: lastError instanceof Error ? lastError.message : "Network error calling Leap API.",
    });
  }

  private async fetchWithTimeout<R>(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    consume: (res: Response) => Promise<R>,
    externalSignal?: AbortSignal,
  ): Promise<R> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new RequestTimeoutError(timeoutMs));
    }, Math.max(1, timeoutMs));

    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const fetchFn = this.fetchImpl;
    try {
      const res = await fetchFn(url, { ...init, signal: controller.signal });
      return await new Promise<R>((resolve, reject) => {
        if (controller.signal.aborted) {
          void res.body?.cancel().catch(() => {});
          reject(controller.signal.reason ?? new Error("Aborted"));
          return;
        }
        const onAbort = () => {
          void res.body?.cancel().catch(() => {});
          reject(controller.signal.reason ?? new Error("Aborted"));
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        consume(res).then(
          (value) => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (err) => {
            controller.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    } catch (err) {
      if (timedOut && !externalSignal?.aborted) {
        throw new RequestTimeoutError(timeoutMs);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
