import { env, getApiBaseUrl, getDefaultBridgePath, isLocalUrl, parseBool } from "../http/request.js";

/**
 * Environment / transport detection. Mirrors PHP isDevelopment()/getDefaultTransport()/
 * isWebhookReachable()/detectAppUrl()/detectWebhookUrl() and Python core/environment.py.
 * A Node process has no ambient HTTP request, so detection is env-var / explicit-URL driven.
 */

const PROD_NAMES = new Set(["production", "prod", "staging", "live"]);
const DEV_NAMES = new Set(["local", "development", "dev", "testing", "test"]);
const CLOUD_URL_VARS = [
  "RENDER_EXTERNAL_URL",
  "RAILWAY_PUBLIC_DOMAIN",
  "VERCEL_URL",
  "FLY_APP_NAME",
  "HEROKU_APP_DEFAULT_DOMAIN_NAME",
];
const SERVER_ENV_FLAGS = ["K_SERVICE", "AWS_EXECUTION_ENV", "DYNO", "RENDER", "RAILWAY_ENVIRONMENT", "VERCEL"];

export type TransportMode = "webhook" | "websocket";

export function isServerEnvironment(): boolean {
  return SERVER_ENV_FLAGS.some((f) => !!env(f));
}

function classify(name: string | undefined): boolean | undefined {
  if (!name) return undefined;
  const l = name.trim().toLowerCase();
  if (PROD_NAMES.has(l)) return false;
  if (DEV_NAMES.has(l)) return true;
  return undefined;
}

export function isDevelopment(): boolean {
  const override = parseBool(env("FEEDPLE_DEV_ENV"));
  if (override !== undefined) return override;
  for (const v of ["NODE_ENV", "APP_ENV", "ENVIRONMENT", "ENV"]) {
    const verdict = classify(env(v));
    if (verdict !== undefined) return verdict;
  }
  if (isServerEnvironment()) return false;
  const appUrl = env("APP_URL");
  if (appUrl) return isLocalUrl(appUrl);
  return false;
}

export const isProduction = (): boolean => !isDevelopment();

const isHttpUrl = (u: string | undefined): u is string => !!u && /^https?:\/\//i.test(u);

export function detectAppUrl(explicitUrl?: string | null): string | null {
  let url: string | undefined;
  if (isHttpUrl(explicitUrl ?? undefined)) {
    url = explicitUrl as string;
  } else {
    const envUrl = env("APP_URL");
    if (isHttpUrl(envUrl) && (!isLocalUrl(envUrl) || !isServerEnvironment())) url = envUrl;
    if (!url) {
      for (const v of CLOUD_URL_VARS) {
        let val = env(v);
        if (val) {
          if (!/^https?:\/\//i.test(val)) val = `https://${val}`;
          url = val;
          break;
        }
      }
    }
    if (!url && isHttpUrl(envUrl)) url = envUrl;
  }
  if (!url) return null;
  url = url.replace(/\/+$/, "");
  // Production public URLs must use HTTPS for secure webhook delivery.
  if (isProduction() && url.startsWith("http://") && !isLocalUrl(url)) url = "https://" + url.slice(7);
  return url;
}

export function detectWebhookUrl(bridgePath?: string | null, appUrl?: string | null): string | null {
  const base = detectAppUrl(appUrl);
  if (!base) return null;
  const path = bridgePath ?? getDefaultBridgePath();
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

export function isLocalApp(appUrl?: string | null): boolean {
  const url = detectAppUrl(appUrl);
  if (url && !isLocalUrl(url)) return false;
  if (isServerEnvironment()) return false;
  const raw = appUrl || env("APP_URL");
  return !!raw && isLocalUrl(raw);
}

export const isLocalBackend = (): boolean => isLocalUrl(getApiBaseUrl());

/** False only when the app is positively local and the backend is remote. */
export const isWebhookReachable = (appUrl?: string | null): boolean => !(isLocalApp(appUrl) && !isLocalBackend());

export function getDefaultTransport(appUrl?: string | null): TransportMode {
  const override = env("FEEDPLE_TRANSPORT");
  const requested = override ? override.toLowerCase() : isDevelopment() ? "websocket" : "webhook";
  if (requested === "webhook" && !isWebhookReachable(appUrl)) return "websocket";
  return requested as TransportMode;
}
