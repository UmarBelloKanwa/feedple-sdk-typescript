import * as os from "node:os";
import { FeedpleDbAdapter } from "../db/adapter.js";
import { Identity, IdentityOptions } from "../auth/identity.js";
import { getWsUrl, isSslVerificationEnabled, parseBool, resolveCaBundle } from "../http/request.js";
import { LogFn } from "../websocket/FeedpleWebSocket.js";
import { detectWebhookUrl, getDefaultTransport, TransportMode } from "../env/environment.js";

export interface FeedpleConfigOptions {
  apiKey?: string;
  db: FeedpleDbAdapter;
  identity?: Identity | IdentityOptions;
  /** WebSocket URL override (default: FEEDPLE_WS_URL or Feedple Cloud). */
  wsUrl?: string;
  /** Schema sync is always over HTTPS; this enables the periodic re-sync timer. */
  autoSync?: boolean;
  syncInterval?: number; // seconds
  reconnectEnabled?: boolean;
  maxRetries?: number | null;
  probeBeforeConnect?: boolean;

  // ── Transport / webhook (mirrors PHP & Python) ─────────────────────────────
  /** "webhook" (stateless signed HTTP bridge) | "websocket". Default: auto-detected. */
  transport?: TransportMode;
  /** Webhook signing secret(s), comma-separated for rotation. Else FEEDPLE_WEBHOOK_SECRET / cache / auto-fetch. */
  webhookSecret?: string;
  /** Public base URL of your app, used to register the webhook endpoint. */
  appUrl?: string;
  /** Webhook path (default: FEEDPLE_BRIDGE_PATH or /api/feedple/bridge). */
  bridgePath?: string;

  // ── TLS ────────────────────────────────────────────────────────────────────
  verifySsl?: boolean | string;
  caBundlePath?: string;
  /** Where the webhook secret cache lives (default: os.tmpdir()). */
  runtimeDir?: string;

  /** Log sink. Default: warnings and errors to console. Pass `() => {}` to silence. */
  logger?: LogFn;
}

const defaultLogger: LogFn = (level, message) => {
  if (level === "warn") console.warn(message);
  else if (level === "error") console.error(message);
};

export class FeedpleConfig {
  public readonly apiKey: string;
  public readonly db: FeedpleDbAdapter;
  public readonly identity: Identity;
  public readonly wsUrl: string;
  public readonly autoSync: boolean;
  public readonly syncInterval: number;
  public readonly reconnectEnabled: boolean;
  public readonly maxRetries: number | null;
  public readonly probeBeforeConnect: boolean;
  public transport: TransportMode;
  public readonly webhookSecret?: string;
  public readonly appUrl?: string;
  public readonly bridgePath?: string;
  public readonly verifySsl: boolean;
  public readonly caBundlePath?: string;
  public readonly runtimeDir: string;
  public readonly logger: LogFn;
  /** True when `transport` was not given and fell back to websocket for lack of a public URL. */
  public readonly transportAutoFallback: boolean = false;

  constructor(options: FeedpleConfigOptions) {
    const apiKey = (options.apiKey || process.env.FEEDPLE_API_KEY || "").trim();
    if (!apiKey) {
      throw new Error("Feedple API key is required. Set options.apiKey or FEEDPLE_API_KEY environment variable.");
    }
    this.apiKey = apiKey;

    if (!options.db) {
      throw new Error("Feedple DB adapter is required. Pass a valid FeedpleDbAdapter instance to options.db.");
    }
    this.db = options.db;

    this.identity = options.identity instanceof Identity ? options.identity : new Identity(options.identity || {});

    this.wsUrl = options.wsUrl || getWsUrl();
    this.autoSync = options.autoSync ?? true;
    this.syncInterval = options.syncInterval ?? 60;
    this.reconnectEnabled = options.reconnectEnabled ?? true;
    this.maxRetries = options.maxRetries ?? null;
    this.probeBeforeConnect = options.probeBeforeConnect ?? false;
    this.webhookSecret = options.webhookSecret?.trim() || undefined;
    this.appUrl = options.appUrl;
    this.bridgePath = options.bridgePath;
    this.runtimeDir = options.runtimeDir ?? os.tmpdir();
    this.logger = options.logger ?? defaultLogger;

    // SSL: explicit option > FEEDPLE_VERIFY_SSL > true
    this.verifySsl = parseBool(options.verifySsl) ?? isSslVerificationEnabled();
    this.caBundlePath = options.caBundlePath ?? resolveCaBundle();

    // Transport: explicit > FEEDPLE_TRANSPORT / environment detection
    if (options.transport !== undefined) {
      const t = String(options.transport).trim().toLowerCase();
      if (t !== "webhook" && t !== "websocket") {
        throw new Error(`transport must be "webhook" or "websocket", got ${JSON.stringify(options.transport)}`);
      }
      this.transport = t;
    } else {
      this.transport = getDefaultTransport(this.appUrl);
      // A webhook needs a public URL to register. A plain Node process has no ambient request to
      // sniff, so fall back to the outbound websocket when none can be detected.
      if (this.transport === "webhook" && detectWebhookUrl(this.bridgePath, this.appUrl) === null) {
        this.transport = "websocket";
        this.transportAutoFallback = true;
      }
    }
  }
}
