import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import { SchemaSyncError } from "../errors/errors.js";

/**
 * Endpoint configuration + HTTP transport.
 * Mirrors PHP's getApiBaseUrl()/getWsUrl()/resolveCaBundle() and Python's core/request.py.
 */

export const FEEDPLE_API_BASE_URL = "https://api.feedple.com/api/v1";
export const FEEDPLE_WS_URL = "wss://api.feedple.com/api/v1/tenants/ws";
export const DEFAULT_BRIDGE_PATH = "/api/feedple/bridge";
export const USER_AGENT = "Feedple-Node-SDK/1.0";

const DEV_API_BASE_URL = "http://localhost:8000/api/v1";
const DEV_WS_URL = "ws://localhost:8000/api/v1/tenants/ws";

export function env(name: string): string | undefined {
  const v = process.env[name];
  if (v === undefined || v.trim() === "") return undefined;
  return v.trim();
}

/** PHP filter_var(FILTER_VALIDATE_BOOLEAN, FILTER_NULL_ON_FAILURE). */
export function parseBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off", ""].includes(s)) return false;
  return undefined;
}

export function isDevEnv(): boolean {
  return parseBool(env("FEEDPLE_DEV_ENV")) ?? false;
}

export function getApiBaseUrl(): string {
  const override = env("FEEDPLE_API_BASE_URL");
  if (override) return override.replace(/\/+$/, "");
  return isDevEnv() ? DEV_API_BASE_URL : FEEDPLE_API_BASE_URL;
}

export function getWsUrl(): string {
  const override = env("FEEDPLE_WS_URL");
  if (override) return override;
  return isDevEnv() ? DEV_WS_URL : FEEDPLE_WS_URL;
}

export function getDefaultBridgePath(): string {
  return env("FEEDPLE_BRIDGE_PATH") ?? DEFAULT_BRIDGE_PATH;
}

export function isSslVerificationEnabled(): boolean {
  return parseBool(env("FEEDPLE_VERIFY_SSL")) ?? true;
}

// ── Local-host helpers ───────────────────────────────────────────────────────

export function isLocalHost(host: string): boolean {
  let h = (host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":") && h.split(":").length === 2) h = h.split(":")[0];
  if (!h) return false;
  return (
    h === "localhost" || h === "0.0.0.0" || h === "::1" || h.startsWith("127.") ||
    h.endsWith(".localhost") || h.endsWith(".test")
  );
}

export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host ? isLocalHost(host) : false;
  } catch {
    return false;
  }
}

// ── CA bundle ────────────────────────────────────────────────────────────────

const COMMON_CA_PATHS = [
  "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Alpine
  "/etc/pki/tls/certs/ca-bundle.crt", // RHEL, CentOS, Fedora
  "/etc/ssl/ca-bundle.pem", // OpenSUSE
  "/etc/pki/tls/cacert.pem",
  "/etc/ssl/cert.pem", // macOS, FreeBSD
  "/usr/local/share/certs/ca-root-nss.crt",
];

export function isValidCaFile(path: string | undefined | null): boolean {
  if (!path) return false;
  try {
    const st = fs.statSync(path);
    fs.accessSync(path, fs.constants.R_OK);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Resolve a CA bundle path: explicit → FEEDPLE_CA_BUNDLE → SSL_CERT_FILE /
 * NODE_EXTRA_CA_CERTS → common OS bundles. Returns undefined to use Node's built-in store.
 */
export function resolveCaBundle(customPath?: string | null): string | undefined {
  for (const c of [customPath, env("FEEDPLE_CA_BUNDLE"), env("SSL_CERT_FILE"), env("NODE_EXTRA_CA_CERTS")]) {
    if (c && isValidCaFile(c)) return c;
  }
  for (const p of COMMON_CA_PATHS) {
    if (isValidCaFile(p)) return p;
  }
  return undefined;
}

export interface TlsOptions {
  verifySsl: boolean;
  caBundlePath?: string;
}

/** Options accepted by https.request / ws for TLS configuration. */
export function buildTlsOptions(opts: TlsOptions): { rejectUnauthorized: boolean; ca?: string | Buffer | Array<string | Buffer> } {
  if (!opts.verifySsl) return { rejectUnauthorized: false };
  if (opts.caBundlePath && isValidCaFile(opts.caBundlePath)) {
    // Keep Node's bundled roots as well, so a partial custom bundle never *reduces* trust unexpectedly.
    return { rejectUnauthorized: true, ca: [...tls.rootCertificates, fs.readFileSync(opts.caBundlePath, "utf-8")] };
  }
  return { rejectUnauthorized: true };
}

// ── HTTP transport (node:http/https so custom CA + verify=false work) ───────

export interface HttpResult {
  status: number;
  body: string;
}

export function httpRequest(
  url: string,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string; timeoutMs?: number } & TlsOptions
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === "https:";
    const lib = isHttps ? https : http;
    const headers: Record<string, string> = { "User-Agent": USER_AGENT, ...(init.headers ?? {}) };
    if (init.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(init.body));

    const req = lib.request(
      u,
      { method: init.method, headers, ...(isHttps ? buildTlsOptions(init) : {}) },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
        res.on("error", reject);
      }
    );
    req.setTimeout(init.timeoutMs ?? 30000, () => req.destroy(new Error(`request timed out after ${init.timeoutMs ?? 30000}ms`)));
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

function sslHint(msg: string): string {
  return (
    msg +
    "\n  → SSL Certificate Verification Issue:" +
    "\n    Your Node environment cannot verify the SSL certificate." +
    "\n    Fix options:" +
    "\n    1. Set FEEDPLE_VERIFY_SSL=false for local testing." +
    "\n    2. Set FEEDPLE_CA_BUNDLE=/path/to/cacert.pem (or NODE_EXTRA_CA_CERTS)."
  );
}

export interface PostSchemaOptions extends TlsOptions {
  apiKey: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
}

/** POST the schema payload to {api}/tenants/schema. Mirrors PHP syncSchemaHttp()'s HTTP leg. */
export async function postSchema(payload: Record<string, unknown>, opts: PostSchemaOptions): Promise<Record<string, any>> {
  const base = (opts.apiBaseUrl ?? getApiBaseUrl()).replace(/\/+$/, "");
  const endpoint = `${base}/tenants/schema`;

  let res: HttpResult;
  try {
    res = await httpRequest(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(payload),
      timeoutMs: opts.timeoutMs ?? 30000,
      verifySsl: opts.verifySsl,
      caBundlePath: opts.caBundlePath,
    });
  } catch (e: any) {
    let msg = `HTTP schema sync failed: ${e?.message ?? e}`;
    if (isLocalUrl(base)) {
      msg +=
        `\n  → The local Feedple server at ${base} is not reachable. Start it (e.g. \`uvicorn\` on port 8000),` +
        "\n    or remove FEEDPLE_DEV_ENV=true to target the production Feedple Cloud.";
    } else if (/certificate|CERT_|self.signed|UNABLE_TO_VERIFY/i.test(`${e?.code ?? ""} ${e?.message ?? ""}`)) {
      msg = sslHint(msg);
    }
    throw new SchemaSyncError(msg, { cause: e });
  }

  if (res.status < 200 || res.status >= 300) {
    throw new SchemaSyncError(`HTTP schema sync returned status ${res.status}: ${res.body}`);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(res.body);
  } catch {
    throw new SchemaSyncError(`Invalid JSON response from schema endpoint: ${res.body}`);
  }
  if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new SchemaSyncError(`Invalid JSON response from schema endpoint: ${res.body}`);
  }
  return decoded as Record<string, any>;
}

/** GET {api}/tenants/webhook/secret. Returns the secret or null. */
export async function fetchWebhookSecretHttp(opts: PostSchemaOptions): Promise<string | null> {
  const base = (opts.apiBaseUrl ?? getApiBaseUrl()).replace(/\/+$/, "");
  try {
    const res = await httpRequest(`${base}/tenants/webhook/secret`, {
      method: "GET",
      headers: { Authorization: `Bearer ${opts.apiKey}`, Accept: "application/json" },
      timeoutMs: opts.timeoutMs ?? 10000,
      verifySsl: opts.verifySsl,
      caBundlePath: opts.caBundlePath,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const data = JSON.parse(res.body);
    return data && typeof data.webhook_secret === "string" && data.webhook_secret ? data.webhook_secret : null;
  } catch {
    return null;
  }
}
