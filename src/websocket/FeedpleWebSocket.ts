import WebSocket from "ws";
import { makeMessage, WebSocketMessage } from "./messages.js";
import { AuthError } from "../errors/errors.js";
import { generateSchemaHash } from "../schema/normalizer.js";
import { safeStringify } from "../serialization/json.js";

const PING_INTERVAL = 10000; // 10s
const RECONNECT_DELAY = 1000; // 1s

export interface FeedpleWebSocketOptions {
  wsUrl: string;
  apiKey: string;
  reconnectEnabled?: boolean;
  maxRetries?: number | null;
  probeBeforeConnect?: boolean;
}

export type IrHandler = (ir: Record<string, any>) => Promise<{
  rows: any[];
  count: number;
  duration_ms: number;
}>;

export class FeedpleWebSocket {
  public readonly wsUrl: string;
  public readonly apiKey: string;
  public sessionId: string | null = null;
  public reconnectEnabled: boolean;
  public maxRetries: number | null;
  public probeBeforeConnect: boolean;

  private ws: WebSocket | null = null;
  private isClosedExplicitly = false;
  private isAuthenticated = false;
  private retryCount = 0;
  private pingTimer: NodeJS.Timeout | null = null;
  private irHandler: IrHandler | null = null;
  private authResolver: (() => void) | null = null;
  private authPromise: Promise<void> | null = null;

  constructor(options: FeedpleWebSocketOptions) {
    this.wsUrl = options.wsUrl;
    this.apiKey = options.apiKey;
    this.reconnectEnabled = options.reconnectEnabled ?? true;
    this.maxRetries = options.maxRetries ?? null;
    this.probeBeforeConnect = options.probeBeforeConnect ?? false;
    this.resetAuthPromise();
  }

  private resetAuthPromise(): void {
    this.authPromise = new Promise<void>((resolve) => {
      this.authResolver = resolve;
    });
  }

  public onIrRequest(handler: IrHandler): void {
    this.irHandler = handler;
  }

  public async connect(): Promise<void> {
    this.isClosedExplicitly = false;

    if (this.probeBeforeConnect) {
      await this.runHttpProbe();
    }

    return this.initWebSocket();
  }

  private async runHttpProbe(): Promise<void> {
    try {
      const probeUrl = this.wsUrl
        .replace(/^wss:\/\//i, "https://")
        .replace(/^ws:\/\//i, "http://");
      const res = await fetch(probeUrl, { method: "GET" });
      if (res.status >= 500) {
        throw new Error(`HTTP Probe returned status ${res.status}`);
      }
    } catch (err: any) {
      throw new Error(`Pre-flight HTTP probe failed: ${err.message}`);
    }
  }

  private initWebSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let isInit = true;

      try {
        this.ws = new WebSocket(this.wsUrl);
      } catch (err) {
        return reject(err);
      }

      this.ws.on("open", () => {
        this.retryCount = 0;
        this.sendAuthRequest()
          .then(() => {
            this.startHeartbeat();
          })
          .catch((err) => {
            if (isInit) reject(err);
          });
      });

      this.ws.on("message", (data: WebSocket.RawData) => {
        try {
          const message: WebSocketMessage = JSON.parse(data.toString());
          this.handleMessage(message, () => {
            if (isInit) {
              isInit = false;
              resolve();
            }
          }, (err) => {
            if (isInit) {
              isInit = false;
              reject(err);
            }
          });
        } catch (e) {
          // Ignore unparseable raw frame
        }
      });

      this.ws.on("error", (err) => {
        if (isInit) {
          isInit = false;
          reject(err);
        }
      });

      this.ws.on("close", () => {
        this.stopHeartbeat();
        this.isAuthenticated = false;
        this.resetAuthPromise();

        if (!this.isClosedExplicitly && this.reconnectEnabled) {
          if (this.maxRetries !== null && this.retryCount >= this.maxRetries) {
            return;
          }
          this.retryCount++;
          setTimeout(() => {
            this.initWebSocket().catch(() => {});
          }, RECONNECT_DELAY);
        }
      });
    });
  }

  private async sendAuthRequest(): Promise<void> {
    const authMsg = makeMessage(
      "auth.request",
      {
        api_key: this.apiKey,
        session_id: this.sessionId,
        sdk_version: "1.0.0",
      },
      this.sessionId
    );
    this.sendRaw(authMsg);
  }

  private sendRaw(message: WebSocketMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not connected");
    }
    this.ws.send(safeStringify(message));
  }

  private handleMessage(
    message: WebSocketMessage,
    onAuthSuccess?: () => void,
    onAuthError?: (err: Error) => void
  ): void {
    switch (message.type) {
      case "auth.ack": {
        if (message.payload && message.payload.session_id) {
          this.sessionId = message.payload.session_id;
        }
        this.isAuthenticated = true;
        if (this.authResolver) {
          this.authResolver();
        }
        if (onAuthSuccess) onAuthSuccess();
        break;
      }

      case "auth.error": {
        const reason = message.payload?.reason || "unknown";
        const reasonLower = reason.toLowerCase();
        if (reasonLower.includes("invalid api key") || reasonLower.includes("unauthorized")) {
          this.reconnectEnabled = false;
        }
        const err = new AuthError(`Auth failed: ${reason}`);
        if (onAuthError) onAuthError(err);
        break;
      }

      case "ping": {
        try {
          this.sendRaw(makeMessage("pong", {}, this.sessionId));
        } catch (_) {}
        break;
      }

      case "pong": {
        break;
      }

      case "schema.ack": {
        break;
      }

      case "ir.request": {
        this.handleIrRequest(message).catch(() => {});
        break;
      }

      case "error": {
        break;
      }

      default:
        break;
    }
  }

  private async handleIrRequest(message: WebSocketMessage): Promise<void> {
    const requestId = message.payload?.request_id;
    if (!requestId) return;

    // Send ir.ack immediately
    try {
      this.sendRaw(makeMessage("ir.ack", { request_id: requestId }, this.sessionId));
    } catch (e) {
      return;
    }

    try {
      if (!this.irHandler) {
        throw new Error("No IR handler registered");
      }

      const res = await this.irHandler(message.payload.ir);

      this.sendRaw(
        makeMessage(
          "ir.result",
          {
            request_id: requestId,
            rows: res.rows,
            count: res.count,
            duration_ms: res.duration_ms,
          },
          this.sessionId
        )
      );
    } catch (err: any) {
      try {
        this.sendRaw(
          makeMessage(
            "ir.error",
            {
              request_id: requestId,
              reason: err.message || String(err),
              code: "EXECUTION_ERROR",
            },
            this.sessionId
          )
        );
      } catch (_) {}
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      try {
        this.sendRaw(makeMessage("ping", {}, this.sessionId));
      } catch (_) {}
    }, PING_INTERVAL);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  public async sendInspectingStatus(): Promise<void> {
    if (!this.isAuthenticated && this.authPromise) {
      await this.authPromise;
    }
    if (this.isAuthenticated) {
      try {
        this.sendRaw(makeMessage("schema.inspecting", {}, this.sessionId));
      } catch (_) {}
    }
  }

  public async sendSchemaUnchanged(): Promise<void> {
    if (!this.isAuthenticated && this.authPromise) {
      await this.authPromise;
    }
    if (this.isAuthenticated) {
      try {
        this.sendRaw(makeMessage("schema.unchanged", {}, this.sessionId));
      } catch (_) {}
    }
  }

  public async sendSchema(schema: Record<string, any>, chunkSize = 10): Promise<void> {
    if (!this.isAuthenticated && this.authPromise) {
      await this.authPromise;
    }

    const tables = Object.entries(schema);
    const total = tables.length;
    const schemaHash = generateSchemaHash(schema);

    try {
      this.sendRaw(makeMessage("schema.started", { table_count: total }, this.sessionId));

      const chunks: Array<Array<[string, any]>> = [];
      for (let i = 0; i < total; i += chunkSize) {
        chunks.push(tables.slice(i, i + chunkSize));
      }

      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const chunkObj: Record<string, any> = {};

        for (let j = 0; j < chunk.length; j++) {
          const [tableName, tableVal] = chunk[j];
          chunkObj[tableName] = tableVal;
          const processed = i * chunkSize + j + 1;

          this.sendRaw(
            makeMessage(
              "schema.progress",
              {
                table: tableName,
                processed,
                total,
                percent: Math.floor((processed / total) * 100),
              },
              this.sessionId
            )
          );
        }

        this.sendRaw(
          makeMessage(
            "schema.data",
            {
              chunk_index: i,
              chunk_total: chunks.length,
              data: chunkObj,
              schema_hash: schemaHash,
            },
            this.sessionId
          )
        );
      }

      this.sendRaw(
        makeMessage(
          "schema.completed",
          {
            schema_hash: schemaHash,
            table_count: total,
          },
          this.sessionId
        )
      );
    } catch (_) {}
  }

  public async close(): Promise<void> {
    this.isClosedExplicitly = true;
    this.reconnectEnabled = false;
    this.stopHeartbeat();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
