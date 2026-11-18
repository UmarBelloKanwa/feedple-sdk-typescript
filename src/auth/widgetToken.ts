import { createHmac } from "node:crypto";

export interface CreateWidgetTokenOptions {
  /** The tenant's `widget_signing_secret` (server-side only; never ship it to the browser). */
  secret: string;
  /** The tenant's widget public key (`wpk_...`). */
  publicKey: string;
  /** The admin's identifier in your app (e.g. email or user id). */
  subject: string;
  /** Token lifetime in seconds. Default 3600, capped at 86400. */
  ttlSeconds?: number;
}

const DEFAULT_TTL_SECONDS = 3600;
const MAX_TTL_SECONDS = 86400;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Mint a short-lived HS256 JWT for the Feedple widget (sent as `X-Widget-Token`).
 * Claims: wpk, sub, role="admin", iat, exp (exp - iat <= 86400).
 */
export function createWidgetToken({ secret, publicKey, subject, ttlSeconds = DEFAULT_TTL_SECONDS }: CreateWidgetTokenOptions): string {
  if (typeof secret !== "string" || secret === "") throw new Error("createWidgetToken: secret is required");
  if (typeof publicKey !== "string" || publicKey === "") throw new Error("createWidgetToken: publicKey is required");
  if (typeof subject !== "string" || subject === "") throw new Error("createWidgetToken: subject is required");

  const requested = Math.floor(Number(ttlSeconds));
  if (!Number.isFinite(requested) || requested <= 0) throw new Error("createWidgetToken: ttlSeconds must be a positive number");
  const ttl = Math.min(requested, MAX_TTL_SECONDS);

  const iat = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const claims = { wpk: publicKey, sub: subject, role: "admin", iat, exp: iat + ttl };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}
