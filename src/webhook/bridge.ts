import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Stateless webhook bridge. Mirrors PHP Core\WebhookBridge and Python core/webhook.py.
 */

export interface SignatureResult {
  valid: boolean;
  reason: string | null;
  timestamp: number | null;
}

export type SecretInput = string | string[] | null | undefined;

export interface BridgeResponse {
  status_code: number;
  body: Record<string, any>;
}

/** Minimal surface WebhookBridge needs from the SDK (avoids a circular import). */
export interface BridgeHost {
  getWebhookSecret(): Promise<string | null>;
  executeIr(ir: Record<string, any>): Promise<{ rows: any[]; count: number; duration_ms: number }>;
  log?(level: "debug" | "info" | "warn" | "error", message: string): void;
}

/**
 * Verify `X-Feedple-Signature: t={timestamp},v1={signature}` over `"{timestamp}.{rawBody}"`.
 * Accepts several secrets (comma-separated string or array) for zero-downtime rotation.
 * Never throws on attacker-controlled input.
 */
export function verifySignature(
  rawBody: string | Buffer,
  signatureHeader: string | null | undefined,
  secret: SecretInput,
  tolerance = 300,
  now: number = Math.floor(Date.now() / 1000)
): SignatureResult {
  if (typeof rawBody !== "string" && !Buffer.isBuffer(rawBody)) {
    return {
      valid: false,
      reason: "rawBody must be the exact raw request body (string or Buffer), not a parsed object",
      timestamp: null,
    };
  }

  const candidates = Array.isArray(secret) ? secret : typeof secret === "string" ? secret.split(",") : [];
  const secrets = candidates.map((s) => String(s).trim()).filter((s) => s !== "");

  if (secrets.length === 0) return { valid: false, reason: "Webhook signing secret is not configured", timestamp: null };
  if (!signatureHeader) return { valid: false, reason: "Missing X-Feedple-Signature header", timestamp: null };

  const parts: Record<string, string> = {};
  for (const item of String(signatureHeader).split(",")) {
    const i = item.indexOf("=");
    if (i > 0) parts[item.slice(0, i).trim()] = item.slice(i + 1).trim();
  }
  if (!("t" in parts) || !("v1" in parts)) return { valid: false, reason: "Malformed X-Feedple-Signature header", timestamp: null };

  const timestamp = /^\d{1,15}$/.test(parts.t) ? Number(parts.t) : NaN;
  if (!Number.isFinite(timestamp)) {
    return { valid: false, reason: "Invalid timestamp in signature header", timestamp: null };
  }
  const ts = Math.trunc(timestamp);
  if (Math.abs(now - ts) > tolerance) {
    return {
      valid: false,
      reason: `Timestamp outside tolerance window of ${tolerance}s (clock skew or replay attack)`,
      timestamp: ts,
    };
  }

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf-8") : rawBody;
  const signed = Buffer.concat([Buffer.from(`${ts}.`, "utf-8"), body]);
  const provided = Buffer.from(parts.v1, "utf-8");

  for (const cand of secrets) {
    const expected = Buffer.from(createHmac("sha256", cand).update(signed).digest("hex"), "utf-8");
    // timingSafeEqual throws on length mismatch: compare lengths first.
    if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
      return { valid: true, reason: null, timestamp: ts };
    }
  }
  return { valid: false, reason: "Invalid webhook signature", timestamp: ts };
}

/** Case/underscore-insensitive header lookup (Node lowercases; also accepts CGI-style `HTTP_*`). */
function header(headers: Record<string, any>, wanted: string): string | null {
  for (const [k, v] of Object.entries(headers ?? {})) {
    let norm = String(k).toLowerCase().replace(/_/g, "-");
    if (norm.startsWith("http-")) norm = norm.slice(5);
    if (norm === wanted) return Array.isArray(v) ? String(v[0] ?? "") : String(v);
  }
  return null;
}

export class WebhookBridge {
  constructor(
    private readonly host: BridgeHost,
    private readonly webhookSecret: SecretInput = null,
    private readonly tolerance = 300
  ) {}

  public static verifySignature = verifySignature;

  /** Process a raw webhook request. Returns `{status_code, body}`; serialise body with safeStringify. */
  public async handle(rawBody: string | Buffer, headers: Record<string, any>): Promise<BridgeResponse> {
    if (typeof rawBody !== "string" && !Buffer.isBuffer(rawBody)) {
      // e.g. express.json() already parsed the body: the signature can only be checked on raw bytes.
      this.host.log?.("error", "Feedple Bridge: handleWebhook() needs the raw body (string/Buffer); got a parsed object. Use express.raw()/a raw-body parser.");
      return {
        status_code: 400,
        body: { status: "error", code: "INVALID_BODY", reason: "Webhook body must be passed as the raw string/Buffer, not a parsed object", request_id: null },
      };
    }
    const signatureHeader = header(headers, "x-feedple-signature");
    const requestIdHeader = header(headers, "x-feedple-request-id");
    const log = (l: "debug" | "info" | "warn" | "error", m: string) => this.host.log?.(l, m);

    // 1. Verify signature
    const secret = this.webhookSecret && (Array.isArray(this.webhookSecret) ? this.webhookSecret.length : this.webhookSecret)
      ? this.webhookSecret
      : await this.host.getWebhookSecret();
    const v = verifySignature(rawBody, signatureHeader, secret, this.tolerance);
    if (!v.valid) {
      log("warn", `Feedple Bridge: signature verification failed: ${v.reason}`);
      return { status_code: 401, body: { status: "error", code: "UNAUTHORIZED", reason: v.reason, request_id: requestIdHeader } };
    }

    // 2. Parse JSON payload
    let data: any;
    try {
      data = JSON.parse(typeof rawBody === "string" ? rawBody : rawBody.toString("utf-8"));
    } catch (e: any) {
      log("warn", `Feedple Bridge: invalid JSON payload: ${e.message}`);
      return {
        status_code: 400,
        body: { status: "error", code: "INVALID_JSON", reason: `Malformed JSON request body: ${e.message}`, request_id: requestIdHeader },
      };
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return {
        status_code: 400,
        body: { status: "error", code: "INVALID_PAYLOAD", reason: "Request payload must be a JSON object", request_id: requestIdHeader },
      };
    }

    const requestId = String(data.request_id ?? requestIdHeader ?? "");
    const ir = data.ir;
    if (ir === null || typeof ir !== "object" || Array.isArray(ir) || Object.keys(ir).length === 0) {
      log("warn", `Feedple Bridge: missing IR object in payload (request_id: ${requestId})`);
      return {
        status_code: 422,
        body: { status: "error", code: "MISSING_IR", reason: "Payload missing valid 'ir' query object", request_id: requestId },
      };
    }

    // 3. Execute IR via SDK
    try {
      const result = await this.host.executeIr(ir);
      return {
        status_code: 200,
        body: {
          status: "success",
          data: result.rows,
          rows: result.rows,
          count: result.count,
          duration_ms: result.duration_ms,
          ir_version: 2,
          request_id: requestId,
        },
      };
    } catch (e: any) {
      const reason = String(e?.message ?? e);
      const code = reason.includes("Access denied to table") ? "POLICY_VIOLATION" : "EXECUTION_ERROR";
      log("error", `Feedple Bridge: IR execution error [${code}]: ${reason} (request_id: ${requestId})`);
      return { status_code: 200, body: { status: "error", code, reason, request_id: requestId } };
    }
  }
}
