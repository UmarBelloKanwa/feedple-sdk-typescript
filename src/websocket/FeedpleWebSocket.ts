import WebSocket from "ws";
import { makeMessage, WebSocketMessage } from "./messages.js";
import { AuthError } from "../errors/errors.js";
import { generateSchemaHash } from "../schema/normalizer.js";
import { safeStringify } from "../serialization/json.js";
import { buildTlsOptions, httpRequest } from "../http/request.js";
import { SDK_VERSION } from "../version.js";

// ── Timing constants (mirror PHP FeedpleWebSocket) ──────────────────────────
export const PING_INTERVAL = 10_000; // ms
export const PONG_TIMEOUT = 30_000; // ms — tolerant of slow synchronous DB work
export const AUTH_TIMEOUT = 5_000; // ms to wait for auth.ack
export const CONNECT_TIMEOUT = 10_000; // ms for the WS handshake
export const RECONNECT_DELAY = 1_000; // ms
export const MAX_RECONNECT_DELAY = 1_000; // ms
export const RATE_LIMIT_DELAY = 30_000; // ms back-off after HTTP 429

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFn = (level: LogLevel, message: string) => void;

export interface FeedpleWebSocketOptions {
  wsUrl: string;
  apiKey: string;
  reconnectEnabled?: boolean;
  maxRetries?: number | null;
  probeBeforeConnect?: boolean;
  verifySsl?: boolean;
  caBundlePath?: string;
  logger?: LogFn;
}

export type IrHandler = (ir: Record<string, any>) => Promise<{
  rows: any[];
  count: number;
  duration_ms: number;
  ir_version?: number;
}>;

/**
 * Mirrors PHP's rule: stop reconnecting on auth.error unless the reason is explicitly temporary.
 */
export function shouldStopOnAuthError(reason: string): boolean {
  const r = reason.toLowerCase();
  return (
    r.includes("invalid") || r.includes("forbidden") || r.includes("unauthorized") ||
    r.includes("account disabled") || r.includes("suspended") || !r.includes("temporary")
  );
}

export class FeedpleWebSocket {
  public readonly wsUrl: string;
  public readonly apiKey: string;
  public sessionId: string | null = null;
  public reconnectEnabled: boolean;
  public maxRetries: number | null;
  public probeBeforeConnect: boolean;
  public reconnectDelay = RECONNECT_DELAY;

  private readonly verifySsl: boolean;
  private caBundlePath?: string;
  private readonly logger: LogFn;

  private ws: WebSocket | null = null;
  private stopRequested = false;
  private authenticated = false;
  private connecting = false;
  private retryCount = 0;
  private lastActivity = Date.now();
  private pingTimer: NodeJS.Timeout | null = null;
  private authTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private irHandler: IrHandler | null = null;
  private onAuthenticatedCb: (() => void | Promise<void>) | null = null;

  private initSettled = true;
  private initResolve: (() => void) | null = null;
  private initReject: ((e: Error) => void) | null = null;

  private authWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

  constructor(options: FeedpleWebSocketOptions) {
    this.wsUrl = options.wsUrl;
    this.apiKey = options.apiKey;
    this.reconnectEnabled = options.reconnectEnabled ?? true;
    this.maxRetries = options.maxRetries ?? null;
    this.probeBeforeConnect = options.probeBeforeConnect ?? false;
    this.verifySsl = options.verifySsl ?? true;
    this.caBundlePath = options.caBundlePath;
    this.logger = options.logger ?? (() => {});
  }

  public onIrRequest(handler: IrHandler): void {
    this.irHandler = handler;
  }

  /** Register a callback invoked after every successful authentication. Mirrors PHP onAuthenticated(). */
  public onAuthenticated(cb: () => void | Promise<void>): void {
    this.onAuthenticatedCb = cb;
  }

  public isAuthenticated(): boolean {
    return this.authenticated;
  }

  /**
   * Start the connection loop. Resolves on the first successful authentication; rejects if
   * authentication is rejected permanently, reconnect is disabled and the first attempt fails,
   * or `maxRetries` is exhausted. Transient failures are retried in the background.
   */
  public connect(): Promise<void> {
    if (this.ws && !this.stopRequested) return this.waitUntilAuthenticated(); // already connecting/connected
    this.stopRequested = false;
    this.retryCount = 0;
    return new Promise<void>((resolve, reject) => {
      this.initSettled = false;
      this.initResolve = resolve;
      this.initReject = reject;
      void this.attemptConnect();
    });
  }

  private settleInit(err?: Error): void {
    if (this.initSettled) return;
    this.initSettled = true;
    if (err) this.initReject?.(err);
    else this.initResolve?.();
  }

  /** Resolves once authenticated; rejects after `timeoutMs` (mirrors PHP waitUntilAuthenticated). */
  public waitUntilAuthenticated(timeoutMs?: number): Promise<void> {
    if (this.authenticated) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const waiter = {
        resolve: () => { if (timer) clearTimeout(timer); resolve(); },
        reject: (e: Error) => { if (timer) clearTimeout(timer); reject(e); },
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.authWaiters = this.authWaiters.filter((w) => w !== waiter);
          reject(new Error("Timed out waiting for connection authentication"));
        }, timeoutMs);
      }
      this.authWaiters.push(waiter);
    });
  }

  private async runHttpProbe(): Promise<void> {
    const probeUrl = this.wsUrl.replace(/^wss:\/\//i, "https://").replace(/^ws:\/\//i, "http://");
    let res;
    try {
      res = await httpRequest(probeUrl, { method: "GET", timeoutMs: 5000, verifySsl: this.verifySsl, caBundlePath: this.caBundlePath });
    } catch (e: any) {
      throw new Error(`HTTP probe network error: could not reach ${probeUrl}: ${e.message}`);
    }
    if (res.status === 429) throw new Error("HTTP probe failed with 429 Too Many Requests: Rate exceeded");
    // 2xx, 3xx, 400, 404, 405, 426 mean the port is up; >=500 is a server fault
    if (res.status >= 500) throw new Error(`HTTP probe failed with server error ${res.status}: ${res.body}`);
  }

  private async attemptConnect(delay = this.reconnectDelay): Promise<void> {
    if (this.stopRequested || this.connecting) return;
    this.connecting = true;
    this.clearReconnectTimer();

    if (this.probeBeforeConnect) {
      try {
        await this.runHttpProbe();
      } catch (e: any) {
        this.connecting = false;
        this.logger("warn", `Feedple: pre-connect probe failed: ${e.message}`);
        this.handleConnectFailure(e, delay);
        return;
      }
      if (this.stopRequested) { this.connecting = false; return; }
    }

    let ws: WebSocket;
    try {
      const tlsOpts = this.wsUrl.startsWith("wss://") ? buildTlsOptions({ verifySsl: this.verifySsl, caBundlePath: this.caBundlePath }) : {};
      ws = new WebSocket(this.wsUrl, { handshakeTimeout: CONNECT_TIMEOUT, ...tlsOpts });
    } catch (e: any) {
      this.connecting = false;
      this.handleConnectFailure(e, delay);
      return;
    }

    let ended = false;
    const endOnce = (err: Error | null, code?: number) => {
      if (ended) return;
      ended = true;
      this.connecting = false;
      this.stopHeartbeat();
      this.clearAuthTimer();
      if (this.ws === ws) this.ws = null;
      this.authenticated = false;
      if (this.stopRequested) return;
      if (err) {
        this.handleConnectFailure(err, delay);
      } else {
        this.logger("warn", `Feedple: connection closed (code=${code}), reconnecting in ${delay}ms`);
        // A clean drop after a successful session is not a "failure": reset the retry budget.
        this.scheduleReconnect(delay);
      }
    };

    this.ws = ws;

    ws.on("open", () => {
      this.connecting = false;
      this.lastActivity = Date.now();
      this.logger("info", "Feedple: connection established");
      this.authTimer = setTimeout(() => {
        if (!this.authenticated && this.ws === ws) {
          this.logger("warn", `Feedple: auth handshake timed out (${AUTH_TIMEOUT / 1000}s), reconnecting`);
          ws.terminate();
        }
      }, AUTH_TIMEOUT);
      try {
        this.sendRaw(
          makeMessage("auth.request", { api_key: this.apiKey, session_id: this.sessionId, sdk_version: SDK_VERSION }, this.sessionId)
        );
        this.logger("info", "Feedple: auth.request sent");
      } catch (e: any) {
        ws.terminate();
        return;
      }
      this.startHeartbeat(ws);
    });

    ws.on("message", (data: WebSocket.RawData) => {
      this.lastActivity = Date.now();
      let message: WebSocketMessage;
      try {
        message = JSON.parse(data.toString());
      } catch (e: any) {
        this.logger("warn", `Feedple: received invalid JSON — ${e.message}`);
        return;
      }
      this.handleMessage(message);
    });

    ws.on("error", (err: Error) => endOnce(err));
    ws.on("close", (code: number) => endOnce(null, code));
  }

  private handleMessage(message: WebSocketMessage): void {
    switch (message?.type) {
      case "auth.ack": {
        this.clearAuthTimer();
        this.sessionId = message.payload?.session_id ?? null;
        this.authenticated = true;
        this.retryCount = 0;
        this.logger("info", `Feedple: session authenticated (session: ${this.sessionId})`);
        const waiters = this.authWaiters;
        this.authWaiters = [];
        waiters.forEach((w) => w.resolve());
        this.settleInit();
        if (this.onAuthenticatedCb) {
          Promise.resolve()
            .then(() => this.onAuthenticatedCb!())
            .catch((e: any) => this.logger("error", `Feedple: onAuthenticated callback failed: ${e?.message ?? e}`));
        }
        break;
      }

      case "auth.error": {
        this.clearAuthTimer();
        const reason = String(message.payload?.reason ?? "unknown");
        this.logger("error", `Feedple: auth failed: ${reason}`);
        const err = new AuthError(`Auth failed: ${reason}`);
        if (shouldStopOnAuthError(reason)) {
          this.stopRequested = true;
          this.reconnectEnabled = false;
          this.settleInit(err);
          const waiters = this.authWaiters;
          this.authWaiters = [];
          waiters.forEach((w) => w.reject(err));
        }
        // Clear session so the next reconnect negotiates a fresh one
        this.sessionId = null;
        this.ws?.close();
        break;
      }

      case "ping":
        try { this.sendRaw(makeMessage("pong", {}, this.sessionId)); } catch { /* connection dropped */ }
        break;

      case "pong":
        break;

      case "schema.ack":
        this.logger("info", `Feedple: schema.ack received (status: ${message.payload?.status ?? "stored"}, version: ${message.payload?.schema_version ?? 1})`);
        break;

      case "ir.request":
        this.handleIrRequest(message).catch(() => {});
        break;

      case "error":
        this.logger("warn", `Feedple: server error received (${message.payload?.code ?? "SERVER_ERROR"}): ${message.payload?.reason ?? "unknown"}`);
        break;

      default:
        this.logger("info", `Feedple: unhandled message type '${message?.type}'`);
        break;
    }
  }

  private sendRaw(message: WebSocketMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.authenticated = false;
      throw new Error("WebSocket is not connected");
    }
    this.ws.send(safeStringify(message));
  }

  private async handleIrRequest(message: WebSocketMessage): Promise<void> {
    const requestId = message.payload?.request_id;
    if (!requestId) return;

    try {
      this.sendRaw(makeMessage("ir.ack", { request_id: requestId }, this.sessionId));
    } catch (e: any) {
      this.logger("error", `Feedple: failed to send ir.ack — ${e.message}`);
      return;
    }

    try {
      if (!this.irHandler) throw new Error("No IR handler registered");
      const res = await this.irHandler(message.payload.ir);
      this.sendRaw(
        makeMessage(
          "ir.result",
          { request_id: requestId, rows: res.rows, count: res.count, duration_ms: res.duration_ms, ir_version: 2 },
          this.sessionId
        )
      );
    } catch (err: any) {
      this.logger("error", `Feedple: IR execution failed (request_id=${requestId}): ${err?.message ?? err}`);
      try {
        this.sendRaw(
          makeMessage("ir.error", { request_id: requestId, reason: err?.message || String(err), code: "EXECUTION_ERROR" }, this.sessionId)
        );
      } catch { /* connection may have closed */ }
    }
  }

  // ── Heartbeat with silent-connection detection ────────────────────────────

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws !== ws) return;
      const silent = Date.now() - this.lastActivity;
      if (silent > PING_INTERVAL + PONG_TIMEOUT) {
        this.logger("warn", `Feedple: connection silent for ${(silent / 1000).toFixed(1)}s (ping timeout), reconnecting...`);
        ws.terminate();
        return;
      }
      try { this.sendRaw(makeMessage("ping", {}, this.sessionId)); } catch { /* onClose handles reconnect */ }
    }, PING_INTERVAL);
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }
  private clearAuthTimer(): void {
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
  }
  private clearReconnectTimer(): void {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  // ── Failure / reconnect policy (mirrors PHP handleConnectFailure) ─────────

  private handleConnectFailure(err: Error, delay: number): void {
    if (!this.reconnectEnabled) {
      this.logger("error", `Feedple: connection failed and reconnect is disabled: ${err.message}`);
      this.stopRequested = true;
      this.settleInit(err);
      return;
    }

    this.retryCount++;
    const msg = err.message || String(err);
    const limited = /429|rate exceeded|too many requests/i.test(msg);
    if (limited) {
      delay = Math.max(delay, RATE_LIMIT_DELAY);
      this.logger("warn", `Feedple: rate limit hit (429 Too Many Requests): ${msg}. Backing off for ${delay}ms before retrying...`);
    } else if (/403|401/.test(msg)) {
      this.logger("warn", `Feedple: connection lost: server rejected connection: ${msg}, reconnecting in ${delay}ms`);
    } else {
      this.logger("warn", `Feedple: connection lost: ${msg}, reconnecting in ${delay}ms`);
    }

    if (this.maxRetries !== null && this.retryCount >= this.maxRetries) {
      this.logger("error", `Feedple: reached max reconnect attempts (${this.maxRetries}), giving up`);
      this.stopRequested = true;
      this.settleInit(err);
      return;
    }
    this.scheduleReconnect(delay);
  }

  private scheduleReconnect(delay: number): void {
    if (this.stopRequested) return;
    this.clearReconnectTimer();
    const next = Math.max(this.reconnectDelay, Math.min(delay * 2, MAX_RECONNECT_DELAY));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptConnect(next);
    }, delay);
  }

  // ── Schema status / chunked schema send (kept for WebSocket-only use) ────

  public async sendInspectingStatus(): Promise<void> {
    if (this.authenticated) {
      try { this.sendRaw(makeMessage("schema.inspecting", {}, this.sessionId)); } catch { /* ignore */ }
    }
  }

  public async sendSchemaUnchanged(): Promise<void> {
    if (this.authenticated) {
      try { this.sendRaw(makeMessage("schema.unchanged", {}, this.sessionId)); } catch { /* ignore */ }
    }
  }

  public async sendSchema(schema: Record<string, any>, chunkSize = 10): Promise<void> {
    if (!this.authenticated) {
      if (this.stopRequested) return;
      this.logger("warn", "Feedple: sendSchema called before authentication, waiting...");
      await this.waitUntilAuthenticated();
    }

    const tables = Object.entries(schema);
    const total = tables.length;
    const schemaHash = generateSchemaHash(schema);

    try {
      this.sendRaw(makeMessage("schema.started", { table_count: total }, this.sessionId));
      const chunks: Array<Array<[string, any]>> = [];
      for (let i = 0; i < total; i += chunkSize) chunks.push(tables.slice(i, i + chunkSize));

      for (let i = 0; i < chunks.length; i++) {
        const chunkObj: Record<string, any> = {};
        for (let j = 0; j < chunks[i].length; j++) {
          const [tableName, tableVal] = chunks[i][j];
          chunkObj[tableName] = tableVal;
          const processed = i * chunkSize + j + 1;
          this.sendRaw(
            makeMessage("schema.progress", { table: tableName, processed, total, percent: Math.floor((processed / total) * 100) }, this.sessionId)
          );
        }
        this.sendRaw(
          makeMessage("schema.data", { chunk_index: i, chunk_total: chunks.length, data: chunkObj, schema_hash: schemaHash }, this.sessionId)
        );
      }
      this.sendRaw(makeMessage("schema.completed", { schema_hash: schemaHash, table_count: total }, this.sessionId));
    } catch (e: any) {
      this.logger("warn", `Feedple: schema transmission interrupted (${e.message}), will retry upon reconnect`);
    }
  }

  /** Close the connection gracefully (code 1000) and stop all reconnect activity. */
  public async close(): Promise<void> {
    this.stopRequested = true;
    this.stopHeartbeat();
    this.clearAuthTimer();
    this.clearReconnectTimer();
    this.settleInit(new Error("WebSocket closed before authentication completed"));
    const pending = this.authWaiters;
    this.authWaiters = [];
    pending.forEach((w) => w.reject(new Error("WebSocket closed")));

    const ws = this.ws;
    this.ws = null;
    this.authenticated = false;
    if (ws) {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        const t = setTimeout(() => { ws.terminate(); resolve(); }, 2000);
        ws.once("close", () => { clearTimeout(t); resolve(); });
        try { ws.close(1000); } catch { ws.terminate(); }
      });
    }
  }
}
