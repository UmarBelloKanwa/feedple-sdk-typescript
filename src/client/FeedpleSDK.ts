import { FeedpleConfig, FeedpleConfigOptions } from "./config.js";
import { FeedpleWebSocket } from "../websocket/FeedpleWebSocket.js";
import { PolicyEngine } from "../auth/policy.js";
import { SQLCompiler } from "../compiler/SQLCompiler.js";
import { getSchema } from "../schema/inspector.js";
import { generateSchemaHash } from "../schema/normalizer.js";
import { buildQueryFromIr } from "../ir/builder.js";
import { fetchWebhookSecretHttp, getApiBaseUrl, env, postSchema } from "../http/request.js";
import { detectWebhookUrl, TransportMode } from "../env/environment.js";
import { BridgeResponse, WebhookBridge } from "../webhook/bridge.js";
import { clearMiss, markMiss, readCachedSecret, recentlyMissed, saveCachedSecret } from "../webhook/secretCache.js";

export interface SchemaSyncResult {
  status: string;
  schema_version: number;
  skipped: boolean;
  tables_count: number;
  registered_webhook_url: string | null;
  webhook_secret: string | null;
}

export interface IrResult {
  rows: any[];
  count: number;
  duration_ms: number;
  /** IR capability advertised to the backend on every result (contract: IR v2). */
  ir_version: number;
}

/** IR version implemented by this SDK; included in every IR result payload. */
export const IR_VERSION = 2;

/** True for `SELECT COUNT(...)` with exactly one field and no GROUP BY. */
export function isScalarCountQuery(ir: Record<string, any>): boolean {
  const groupBy = Array.isArray(ir.group_by) ? ir.group_by : ir.group_by ? [ir.group_by] : [];
  if (groupBy.some((g: unknown) => String(g).trim() !== "")) return false;
  if (!Array.isArray(ir.fields) || ir.fields.length !== 1) return false;
  const f = ir.fields[0] ?? {};
  if (f.expression !== undefined && f.expression !== null && String(f.expression).toLowerCase().includes("count")) return true;
  return typeof f.column === "string" && /^\s*COUNT\s*\(/i.test(f.column);
}

export class FeedpleSDK {
  public readonly config: FeedpleConfig;
  public readonly policy: PolicyEngine;
  public readonly ws: FeedpleWebSocket;

  private lastSchemaHash: string | null = null;
  private autoSyncTimer: NodeJS.Timeout | null = null;
  private webhookSecret: string | null = null;

  constructor(options: FeedpleConfigOptions) {
    this.config = new FeedpleConfig(options);
    this.policy = new PolicyEngine(this.config.identity);
    this.webhookSecret = this.config.webhookSecret ?? null;

    if (this.config.transportAutoFallback) {
      this.log("info", "Feedple: no public app URL detected, defaulting to websocket transport");
    }

    // Constructed in every mode (cheap, not connected until connect()) so `sdk.ws` is always usable.
    this.ws = new FeedpleWebSocket({
      wsUrl: this.config.wsUrl,
      apiKey: this.config.apiKey,
      reconnectEnabled: this.config.reconnectEnabled,
      maxRetries: this.config.maxRetries,
      probeBeforeConnect: this.config.probeBeforeConnect,
      verifySsl: this.config.verifySsl,
      caBundlePath: this.config.caBundlePath,
      logger: this.config.logger,
    });

    this.ws.onIrRequest((ir) => this.executeIr(ir));
  }

  public log(level: "debug" | "info" | "warn" | "error", message: string): void {
    try { this.config.logger(level, message); } catch { /* logging must never throw */ }
  }

  public get transport(): TransportMode {
    return this.config.transport;
  }
  public getTransport(): TransportMode {
    return this.config.transport;
  }
  public setTransport(transport: TransportMode): void {
    const t = String(transport).trim().toLowerCase();
    if (t !== "webhook" && t !== "websocket") throw new Error(`transport must be "webhook" or "websocket", got ${JSON.stringify(transport)}`);
    this.config.transport = t;
  }
  public isSslVerified(): boolean {
    return this.config.verifySsl;
  }
  public getCaBundlePath(): string | undefined {
    return this.config.caBundlePath;
  }

  // ── IR execution ───────────────────────────────────────────────────────────

  /** Validate RBAC, build SQL from the IR, execute it, and return rows. Mirrors PHP executeIr(). */
  public async executeIr(ir: Record<string, any>): Promise<IrResult> {
    this.policy.validateIrAccess(ir);

    const { sql, params } = buildQueryFromIr(ir as any, this.config.db.engineType);
    const start = Date.now();
    let rows: any[];
    try {
      rows = await this.config.db.query(sql, params);
    } catch (e: any) {
      this.log("error", `Feedple: database query failed (${e?.message ?? e}) | SQL: ${sql}`);
      throw e;
    }
    const durationMs = Date.now() - start;

    // Only a lone COUNT aggregate (no GROUP BY) is a scalar: report its value as the count.
    // Any other single-row result (e.g. SELECT id ... LIMIT 1) has count = rows.length, never
    // the column's value.
    let count = rows.length;
    if (count === 1 && isScalarCountQuery(ir) && rows[0] && typeof rows[0] === "object") {
      const vals = Object.values(rows[0]);
      if (vals.length === 1) {
        const v = vals[0];
        const n = typeof v === "bigint" ? Number(v) : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) count = n;
      }
    }

    return { rows, count, duration_ms: durationMs, ir_version: IR_VERSION };
  }

  /** Build a SQLCompiler for raw-SQL validation. Prefer IR-based queries. */
  public buildCompiler(): SQLCompiler {
    return new SQLCompiler(this.policy, this.config.db.engineType);
  }

  // ── Webhook ────────────────────────────────────────────────────────────────

  /** Resolve the signing secret: explicit → env → secure disk cache → auto-fetch (with back-off). */
  public async getWebhookSecret(): Promise<string | null> {
    if (this.webhookSecret) return this.webhookSecret;

    const envSecret = env("FEEDPLE_WEBHOOK_SECRET");
    if (envSecret) return (this.webhookSecret = envSecret);

    const cached = readCachedSecret(this.config.runtimeDir, (m) => this.log("warn", m));
    if (cached) return (this.webhookSecret = cached);

    // Don't hit the network on every (possibly unauthenticated) request while fetches fail.
    if (recentlyMissed(this.config.runtimeDir)) return null;

    const secret = await this.fetchWebhookSecret();
    if (!secret) markMiss(this.config.runtimeDir);
    return secret;
  }

  public saveWebhookSecret(secret: string): void {
    this.webhookSecret = secret.trim();
    saveCachedSecret(this.config.runtimeDir, this.webhookSecret);
    clearMiss(this.config.runtimeDir);
  }

  public async fetchWebhookSecret(apiBaseUrl?: string): Promise<string | null> {
    const secret = await fetchWebhookSecretHttp({
      apiKey: this.config.apiKey,
      apiBaseUrl,
      verifySsl: this.config.verifySsl,
      caBundlePath: this.config.caBundlePath,
    });
    if (secret) {
      this.saveWebhookSecret(secret);
      return this.webhookSecret;
    }
    return null;
  }

  public webhookBridge(tolerance = 300): WebhookBridge {
    return new WebhookBridge(this, this.webhookSecret, tolerance);
  }

  /**
   * Verify + execute a signed webhook request. `rawBody` must be the exact bytes received.
   * Returns `{ status_code, body }` — serialise `body` with `safeStringify`.
   */
  public handleWebhook(rawBody: string | Buffer, headers: Record<string, any>, tolerance = 300): Promise<BridgeResponse> {
    return this.webhookBridge(tolerance).handle(rawBody, headers);
  }

  // ── Schema sync (always over HTTPS) ────────────────────────────────────────

  /**
   * One-shot schema synchronisation over HTTPS: inspect, hash, and POST to /tenants/schema when
   * changed. Mirrors PHP syncSchemaHttp().
   */
  public async syncSchemaHttp(opts: { apiBaseUrl?: string; force?: boolean; webhookUrl?: string } = {}): Promise<SchemaSyncResult> {
    this.log("info", "Feedple: inspecting database schema for HTTP sync...");
    const schema = await getSchema(this.config.db, this.config.identity);
    const tablesCount = Object.keys(schema).length;
    const newHash = generateSchemaHash(schema);

    if (!opts.force && this.lastSchemaHash !== null && this.lastSchemaHash === newHash) {
      this.log("info", "Feedple: schema unchanged locally, skipping HTTP upload");
      return { status: "success", schema_version: 0, skipped: true, tables_count: tablesCount, registered_webhook_url: null, webhook_secret: null };
    }

    // transport_mode tells the backend how to deliver runtime queries.
    const payload: Record<string, unknown> = { schema, transport_mode: this.config.transport };
    if (opts.webhookUrl) {
      payload.webhook_url = opts.webhookUrl;
      payload.transport_mode = "webhook";
    } else if (this.config.transport === "webhook") {
      const detected = detectWebhookUrl(this.config.bridgePath, this.config.appUrl);
      if (detected) payload.webhook_url = detected;
    }

    const decoded = await postSchema(payload, {
      apiKey: this.config.apiKey,
      apiBaseUrl: opts.apiBaseUrl ?? getApiBaseUrl(),
      verifySsl: this.config.verifySsl,
      caBundlePath: this.config.caBundlePath,
    });

    this.lastSchemaHash = newHash;
    if (decoded.webhook_secret) this.saveWebhookSecret(String(decoded.webhook_secret));
    this.log("info", `Feedple: schema synced via HTTP (status: ${decoded.status ?? "success"}, version: ${decoded.schema_version ?? 1})`);

    return {
      status: String(decoded.status ?? "success"),
      schema_version: Number(decoded.schema_version ?? 1),
      skipped: Boolean(decoded.skipped ?? false),
      tables_count: Number(decoded.tables_count ?? tablesCount),
      registered_webhook_url: decoded.registered_webhook_url ?? null,
      webhook_secret: decoded.webhook_secret ?? null,
    };
  }

  /**
   * Inspect the schema and sync it over HTTPS; the open WebSocket (if any) only receives status
   * notifications. Mirrors PHP syncSchema().
   */
  public async syncSchema(webhookUrl?: string): Promise<SchemaSyncResult> {
    await this.ws.sendInspectingStatus();
    const result = await this.syncSchemaHttp({ webhookUrl });
    if (result.skipped) await this.ws.sendSchemaUnchanged();
    return result;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /** Verify DB connectivity. Mirrors PHP verifyDbConnection(). */
  private async verifyDbConnection(): Promise<void> {
    try {
      await this.config.db.query("SELECT 1");
    } catch (e: any) {
      throw new Error(`Feedple SDK could not connect to the database: ${e?.message ?? e}`, { cause: e });
    }
  }

  /**
   * Start the SDK. `websocket` transport: opens the WebSocket and resolves once authenticated.
   * `webhook` transport: stateless — no socket; your app serves `handleWebhook()`.
   * With `autoSync`, the schema is synced over HTTPS now and then every `syncInterval` seconds.
   */
  public async connect(): Promise<void> {
    await this.verifyDbConnection();

    if (this.config.transport === "websocket") {
      await this.ws.connect();
    } else {
      this.log("info", "Feedple: SDK initialized (stateless webhook mode)");
    }

    if (this.config.autoSync) {
      try {
        await this.syncSchema();
      } catch (e: any) {
        // A failed initial sync must not take the app down; the timer retries.
        this.log("warn", `Feedple: schema sync failed: ${e?.message ?? e}`);
      }
      this.startAutoSync();
    }
  }

  private startAutoSync(): void {
    this.stopAutoSync();
    this.autoSyncTimer = setInterval(() => {
      this.syncSchema().catch((e: any) => this.log("warn", `Feedple: schema sync failed: ${e?.message ?? e}`));
    }, this.config.syncInterval * 1000);
    // Never keep a process alive just for the sync timer.
    this.autoSyncTimer.unref?.();
  }

  private stopAutoSync(): void {
    if (this.autoSyncTimer) {
      clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  /** Alias of close() (PHP/Python name). */
  public stop(): Promise<void> {
    return this.close();
  }

  /** Close the SDK connection and stop background sync timers. */
  public async close(): Promise<void> {
    this.stopAutoSync();
    await this.ws.close();
    if (this.config.db.close) {
      await this.config.db.close();
    }
  }
}

