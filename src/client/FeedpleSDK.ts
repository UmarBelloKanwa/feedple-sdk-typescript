import { FeedpleConfig, FeedpleConfigOptions } from "./config.js";
import { FeedpleWebSocket } from "../websocket/FeedpleWebSocket.js";
import { PolicyEngine } from "../auth/policy.js";
import { getSchema } from "../schema/inspector.js";
import { generateSchemaHash } from "../schema/normalizer.js";
import { buildQueryFromIr } from "../ir/builder.js";

export class FeedpleSDK {
  public readonly config: FeedpleConfig;
  public readonly policy: PolicyEngine;
  public readonly ws: FeedpleWebSocket;

  private lastSchemaHash: string | null = null;
  private autoSyncTimer: NodeJS.Timeout | null = null;

  constructor(options: FeedpleConfigOptions) {
    this.config = new FeedpleConfig(options);
    this.policy = new PolicyEngine(this.config.identity);

    this.ws = new FeedpleWebSocket({
      wsUrl: this.config.wsUrl,
      apiKey: this.config.apiKey,
      reconnectEnabled: this.config.reconnectEnabled,
      maxRetries: this.config.maxRetries,
      probeBeforeConnect: this.config.probeBeforeConnect,
    });

    this.setupIrHandler();
  }

  private setupIrHandler(): void {
    this.ws.onIrRequest(async (ir: Record<string, any>) => {
      const startTime = Date.now();

      // 1. Validate RBAC table permissions
      this.policy.validateIrAccess(ir);

      // 2. Build SQL query from IR
      const { sql, params } = buildQueryFromIr(ir as any, this.config.db.engineType);

      // 3. Execute query against database adapter
      const rows = await this.config.db.query(sql, params);
      const durationMs = Date.now() - startTime;

      return {
        rows,
        count: rows.length,
        duration_ms: durationMs,
      };
    });
  }

  /**
   * Connect to Feedple platform via WebSocket and start schema sync.
   */
  public async connect(): Promise<void> {
    await this.ws.connect();

    if (this.config.autoSync) {
      await this.syncSchema();
      this.startAutoSync();
    }
  }

  /**
   * Inspect current database schema, calculate hash, and transmit changes if updated.
   */
  public async syncSchema(): Promise<void> {
    await this.ws.sendInspectingStatus();

    const schema = await getSchema(this.config.db, this.config.identity);
    const currentHash = generateSchemaHash(schema);

    if (this.lastSchemaHash && this.lastSchemaHash === currentHash) {
      await this.ws.sendSchemaUnchanged();
      return;
    }

    await this.ws.sendSchema(schema);
    this.lastSchemaHash = currentHash;
  }

  private startAutoSync(): void {
    this.stopAutoSync();
    const intervalMs = this.config.syncInterval * 1000;
    this.autoSyncTimer = setInterval(() => {
      this.syncSchema().catch(() => {});
    }, intervalMs);
  }

  private stopAutoSync(): void {
    if (this.autoSyncTimer) {
      clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  /**
   * Close SDK connection and stop background sync timers.
   */
  public async close(): Promise<void> {
    this.stopAutoSync();
    await this.ws.close();
    if (this.config.db.close) {
      await this.config.db.close();
    }
  }
}
