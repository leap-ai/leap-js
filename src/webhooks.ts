import { LeapWebhookVerificationError } from "./errors.js";

export type HeaderSource =
  | Headers
  | Record<string, string | string[] | undefined>;

export interface VerifyWebhookOptions {
  /** Raw unparsed UTF-8 request body string or exact raw bytes. */
  payload: string | Uint8Array;
  /** Incoming HTTP headers containing webhook-id, webhook-timestamp, and webhook-signature. */
  headers: HeaderSource;
  /** Signing secret (`whsec_...`) from Leap. */
  secret: string;
  /** Allowed clock skew in seconds (default 300). Set 0 to disable timestamp check. */
  toleranceSeconds?: number;
  /** Override current Unix time in seconds (for deterministic tests). */
  nowSeconds?: number;
}

function getHeader(headers: HeaderSource, name: string): string | null {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) return v[0] ?? null;
      return v ?? null;
    }
  }
  return null;
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Verify a Leap webhook delivery following the Standard Webhooks specification.
 * Throws `LeapWebhookVerificationError` on invalid signature or expired timestamp.
 */
export async function verifyWebhookSignature(
  options: VerifyWebhookOptions,
): Promise<{ id: string; timestamp: number }> {
  const id = getHeader(options.headers, "webhook-id");
  const timestampRaw = getHeader(options.headers, "webhook-timestamp");
  const signatureHeader = getHeader(options.headers, "webhook-signature");

  if (!id || !timestampRaw || !signatureHeader) {
    throw new LeapWebhookVerificationError(
      "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).",
    );
  }

  const timestamp = Number(timestampRaw);
  if (!Number.isInteger(timestamp) || timestamp <= 0) {
    throw new LeapWebhookVerificationError("Invalid webhook-timestamp header.");
  }

  const tolerance = options.toleranceSeconds ?? 300;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new LeapWebhookVerificationError(
      "toleranceSeconds must be a non-negative finite number.",
    );
  }
  if (tolerance > 0) {
    const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - timestamp) > tolerance) {
      throw new LeapWebhookVerificationError(
        `Webhook timestamp is outside the ${tolerance}s tolerance window.`,
      );
    }
  }

  if (!options.secret) {
    throw new LeapWebhookVerificationError("Webhook signing secret is required.");
  }
  const secretRaw = options.secret.startsWith("whsec_")
    ? options.secret.slice("whsec_".length)
    : options.secret;
  const secretBytes = decodeBase64(secretRaw);
  if (secretBytes.length === 0) {
    throw new LeapWebhookVerificationError("Webhook signing secret could not be decoded.");
  }

  const encoder = new TextEncoder();
  const prefixBytes = encoder.encode(`${id}.${timestampRaw}.`);
  const payloadBytes =
    typeof options.payload === "string"
      ? encoder.encode(options.payload)
      : options.payload;
  const signedContent = concatBytes(prefixBytes, payloadBytes);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    secretBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expectedMac = new Uint8Array(
    await crypto.subtle.sign("HMAC", cryptoKey, signedContent as BufferSource),
  );

  const candidates = signatureHeader.trim().split(/\s+/);
  for (const entry of candidates) {
    const comma = entry.indexOf(",");
    if (comma === -1) continue;
    const version = entry.slice(0, comma);
    const sigB64 = entry.slice(comma + 1);
    if (version !== "v1" || !sigB64) continue;
    try {
      const provided = decodeBase64(sigB64);
      if (constantTimeEqual(expectedMac, provided)) {
        return { id, timestamp };
      }
    } catch {
      continue;
    }
  }

  throw new LeapWebhookVerificationError("Webhook signature did not match any v1 signature.");
}
