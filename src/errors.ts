import type { components } from "./generated/schema.js";

export type LeapErrorPayload = components["schemas"]["Error"]["error"];

export type LeapErrorCode =
  | LeapErrorPayload["code"]
  | "network_error"
  | "timeout"
  | "redirect_not_allowed";

export class LeapError extends Error {
  readonly status: number;
  readonly type: LeapErrorPayload["type"] | "network_error";
  readonly code: LeapErrorCode;
  readonly param: string | null;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;

  constructor(options: {
    message: string;
    status: number;
    type?: LeapErrorPayload["type"] | "network_error";
    code?: LeapErrorCode;
    param?: string | null;
    requestId?: string | null;
    retryAfterSeconds?: number | null;
    idempotencyKey?: string | null;
    body?: unknown;
  }) {
    super(options.message);
    this.name = "LeapError";
    this.status = options.status;
    this.type = options.type ?? "api_error";
    this.code = options.code ?? "internal_error";
    this.param = options.param ?? null;
    this.requestId = options.requestId ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.idempotencyKey = options.idempotencyKey ?? null;
    this.body = options.body;
  }
}

export class LeapGenerationError extends Error {
  readonly generation: components["schemas"]["Generation"];

  constructor(generation: components["schemas"]["Generation"]) {
    const detail = generation.error?.message ?? `Generation ${generation.id} ended with status "${generation.status}".`;
    super(detail);
    this.name = "LeapGenerationError";
    this.generation = generation;
  }
}

export class LeapTimeoutError extends Error {
  readonly generationId: string | null;
  readonly idempotencyKey: string | null;

  constructor(generationId: string | null, timeoutMs: number, idempotencyKey?: string | null) {
    const target = generationId
      ? `generation ${generationId}`
      : idempotencyKey
        ? `generation creation (idempotency-key: ${idempotencyKey})`
        : "generation";
    super(`Timed out after ${timeoutMs} ms waiting for ${target}.`);
    this.name = "LeapTimeoutError";
    this.generationId = generationId;
    this.idempotencyKey = idempotencyKey ?? null;
  }
}

export class LeapWebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeapWebhookVerificationError";
  }
}

export function parseRetryAfterSeconds(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return null;
}

export function parseLeapErrorResponse(
  status: number,
  body: unknown,
  retryAfterHeader: string | null,
  idempotencyKey?: string | null,
): LeapError {
  const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader);
  if (
    body &&
    typeof body === "object" &&
    "error" in body &&
    body.error &&
    typeof body.error === "object"
  ) {
    const err = body.error as Partial<LeapErrorPayload>;
    return new LeapError({
      status,
      message: typeof err.message === "string" ? err.message : `Leap API returned HTTP ${status}.`,
      type: err.type ?? "api_error",
      code: err.code ?? "internal_error",
      param: typeof err.param === "string" ? err.param : null,
      requestId: typeof err.request_id === "string" ? err.request_id : null,
      retryAfterSeconds,
      idempotencyKey: idempotencyKey ?? null,
      body,
    });
  }
  return new LeapError({
    status,
    message: `Leap API returned HTTP ${status}.`,
    retryAfterSeconds,
    idempotencyKey: idempotencyKey ?? null,
    body,
  });
}
