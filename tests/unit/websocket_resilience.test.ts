import { describe, it, expect, afterEach } from "vitest";
import { WebSocketServer } from "ws";
import { FeedpleWebSocket, shouldStopOnAuthError, PONG_TIMEOUT, AUTH_TIMEOUT, CONNECT_TIMEOUT, PING_INTERVAL, RATE_LIMIT_DELAY, RECONNECT_DELAY } from "../../src/websocket/FeedpleWebSocket.js";
import { SDK_VERSION } from "../../src/version.js";
import { FeedpleSDK } from "../../src/index.js";
import { makeSqlite } from "../helpers/sqlite.js";
import pkg from "../../package.json" with { type: "json" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return true; await sleep(25); }
  return false;
};

let wss: WebSocketServer | undefined;
let clients: FeedpleWebSocket[] = [];
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients = [];
  await new Promise((r) => (wss ? wss.close(r) : r(null)));
  wss = undefined;
});

async function server(onConn: (ws: any, n: number) => void) {
  wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss!.on("listening", r));
  let n = 0;
  wss.on("connection", (ws) => onConn(ws, ++n));
  return `ws://127.0.0.1:${(wss.address() as any).port}`;
}
/** WS server whose first `rejectFirst` handshakes fail with HTTP 503 (deterministic: no port reuse races). */
async function flakyServer(rejectFirst: number, onConn?: (ws: any) => void) {
  wss = new WebSocketServer({
    port: 0,
    verifyClient: (_info, cb) => (attempts++ < rejectFirst ? cb(false, 503, "Service Unavailable") : cb(true)),
  });
  let attempts = 0;
  await new Promise<void>((r) => wss!.on("listening", r));
  wss.on("connection", (ws) => (onConn ?? ((w: any) => w.on("message", (raw: any) => { if (JSON.parse(raw).type === "auth.request") ack(w); })))(ws));
  return { url: `ws://127.0.0.1:${(wss.address() as any).port}`, attempts: () => attempts };
}
const client = (url: string, o: any = {}) => {
  const c = new FeedpleWebSocket({ wsUrl: url, apiKey: "k", logger: () => {}, ...o });
  clients.push(c);
  return c;
};
const ack = (ws: any, sid = "s1") => ws.send(JSON.stringify({ type: "auth.ack", payload: { session_id: sid } }));

describe("constants & policy", () => {
  it("match the PHP SDK", () => {
    expect(PING_INTERVAL).toBe(10_000);
    expect(PONG_TIMEOUT).toBe(30_000);
    expect(AUTH_TIMEOUT).toBe(5_000);
    expect(CONNECT_TIMEOUT).toBe(10_000);
    expect(RATE_LIMIT_DELAY).toBe(30_000);
    expect(RECONNECT_DELAY).toBe(1_000);
  });
  it("auth error policy: stop unless temporary", () => {
    for (const r of ["Invalid API key", "forbidden", "Unauthorized", "account disabled", "suspended", "unknown"]) expect(shouldStopOnAuthError(r)).toBe(true);
    expect(shouldStopOnAuthError("temporary outage")).toBe(false);
  });
  it("SDK_VERSION matches package.json", () => {
    expect(SDK_VERSION).toBe(pkg.version);
  });
});

describe("FeedpleWebSocket behaviour", () => {
  it("sends the SDK version in auth.request and runs onAuthenticated", async () => {
    let auth: any;
    const url = await server((ws) => ws.on("message", (raw: any) => { const m = JSON.parse(raw); if (m.type === "auth.request") { auth = m.payload; ack(ws); } }));
    const c = client(url, { reconnectEnabled: false });
    let called = 0;
    c.onAuthenticated(() => { called++; });
    await c.connect();
    await until(() => called === 1);
    expect(auth.sdk_version).toBe(SDK_VERSION);
    expect(c.isAuthenticated()).toBe(true);
    await c.waitUntilAuthenticated(100);
  });

  it("permanent auth.error rejects connect(), stops reconnecting and clears the session", async () => {
    let auths = 0;
    const url = await server((ws) => ws.on("message", (raw: any) => {
      if (JSON.parse(raw).type === "auth.request") { auths++; ws.send(JSON.stringify({ type: "auth.error", payload: { reason: "Invalid API key" } })); }
    }));
    const c = client(url);
    await expect(c.connect()).rejects.toThrow(/Auth failed: Invalid API key/);
    await sleep(1500);
    expect(auths).toBe(1); // did not hammer the server
    expect(c.sessionId).toBeNull();
  });

  it("reconnects after a server drop and resumes with the previous session id", async () => {
    const sessions: Array<string | null> = [];
    const url = await server((ws, n) => ws.on("message", (raw: any) => {
      const m = JSON.parse(raw);
      if (m.type === "auth.request") {
        sessions.push(m.payload.session_id);
        ack(ws, `s${n}`);
        if (n === 1) setTimeout(() => ws.close(1012), 100);
      }
    }));
    const c = client(url);
    await c.connect();
    expect(await until(() => sessions.length === 2, 6000)).toBe(true);
    expect(sessions).toEqual([null, "s1"]);
  });

  it("auth handshake timeout reconnects instead of hanging", async () => {
    let auths = 0;
    const url = await server((ws, n) => ws.on("message", (raw: any) => {
      if (JSON.parse(raw).type === "auth.request") { auths++; if (n >= 2) ack(ws); /* first connection never acks */ }
    }));
    const c = client(url);
    const t = Date.now();
    await c.connect();
    expect(auths).toBeGreaterThanOrEqual(2);
    expect(Date.now() - t).toBeGreaterThanOrEqual(AUTH_TIMEOUT - 200);
  }, 15_000);

  it("keeps retrying transient failures in the background; connect() resolves once the server is up", async () => {
    const s = await flakyServer(2);
    const c = client(s.url);
    await c.connect();
    expect(c.isAuthenticated()).toBe(true);
    expect(s.attempts()).toBe(3); // two 503s, then success
  }, 15_000);

  it("rejects connect() when reconnect is disabled or maxRetries is exhausted", async () => {
    const s = await flakyServer(Infinity);
    await expect(client(s.url, { reconnectEnabled: false }).connect()).rejects.toThrow(/503/);
    expect(s.attempts()).toBe(1);
    await expect(client(s.url, { maxRetries: 2 }).connect()).rejects.toThrow(/503/);
    expect(s.attempts()).toBe(1 + 2);
  }, 15_000);

  it("close() sends a normal close frame (1000) and stops reconnecting", async () => {
    let code: number | undefined;
    let conns = 0;
    const url = await server((ws) => {
      conns++;
      ws.on("close", (c: number) => { code = c; });
      ws.on("message", (raw: any) => { if (JSON.parse(raw).type === "auth.request") ack(ws); });
    });
    const c = client(url);
    await c.connect();
    await c.close();
    expect(await until(() => code !== undefined)).toBe(true);
    expect(code).toBe(1000);
    await sleep(1400);
    expect(conns).toBe(1);
  });

  it("close() during connect() rejects it rather than hanging", async () => {
    const s = await flakyServer(Infinity);
    const c = client(s.url);
    const p = c.connect();
    p.catch(() => {});
    await sleep(100);
    await c.close();
    await expect(p).rejects.toThrow();
  });

  it("answers server pings and ignores invalid JSON / unknown types", async () => {
    let pong = false;
    const url = await server((ws) => ws.on("message", (raw: any) => {
      const m = JSON.parse(raw);
      if (m.type === "auth.request") { ack(ws); ws.send("not json"); ws.send(JSON.stringify({ type: "mystery" })); ws.send(JSON.stringify({ type: "ping", payload: {} })); }
      if (m.type === "pong") pong = true;
    }));
    await client(url, { reconnectEnabled: false }).connect();
    expect(await until(() => pong)).toBe(true);
  });
});

describe("SDK websocket transport end-to-end", () => {
  it("executes an ir.request against a real DB and returns ir.result", async () => {
    let result: any;
    const url = await server((ws) => ws.on("message", (raw: any) => {
      const m = JSON.parse(raw);
      if (m.type === "auth.request") {
        ack(ws);
        ws.send(JSON.stringify({ type: "ir.request", payload: { request_id: "q1", ir: { operation: "query", table: "users", order_by: ["id"] } } }));
      }
      if (m.type === "ir.result" || m.type === "ir.error") result = m;
    }));
    const sdk = new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, identity: { allTables: true }, transport: "websocket", wsUrl: url, autoSync: false, logger: () => {} });
    await sdk.connect();
    expect(await until(() => !!result)).toBe(true);
    expect(result.type).toBe("ir.result");
    expect(result.payload).toMatchObject({ request_id: "q1", count: 2 });
    expect(result.payload.rows.map((r: any) => r.name)).toEqual(["Alice", "Bob"]);
    await sdk.close();
  });

  it("auto-sync timer does not keep the process alive and a failed sync does not crash connect()", async () => {
    const url = await server((ws) => ws.on("message", (raw: any) => { if (JSON.parse(raw).type === "auth.request") ack(ws); }));
    process.env.FEEDPLE_API_BASE_URL = "http://127.0.0.1:1/api/v1";
    try {
      const sdk = new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, identity: { allTables: true }, transport: "websocket", wsUrl: url, autoSync: true, syncInterval: 1, logger: () => {} });
      await expect(sdk.connect()).resolves.toBeUndefined();
      await sdk.close();
    } finally {
      delete process.env.FEEDPLE_API_BASE_URL;
    }
  });

  it("webhook mode connect() opens no socket and fails fast on an unreachable DB", async () => {
    const sdk = new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, transport: "webhook", autoSync: false, logger: () => {} });
    await sdk.connect();
    expect(sdk.ws.isAuthenticated()).toBe(false);
    const bad = new FeedpleSDK({
      apiKey: "k", transport: "webhook", autoSync: false, logger: () => {},
      db: { engineType: "sqlite", query: async () => { throw new Error("no db"); }, inspectSchema: async () => ({}) },
    });
    await expect(bad.connect()).rejects.toThrow(/could not connect to the database: no db/);
  });
});

describe("lifecycle edge cases", () => {
  it("connect() can be called again after close() and still reconnects on drops", async () => {
    const sessions: Array<string | null> = [];
    const url = await server((ws, n) => ws.on("message", (raw: any) => {
      const m = JSON.parse(raw);
      if (m.type === "auth.request") { sessions.push(m.payload.session_id); ack(ws, `s${n}`); if (n === 2) setTimeout(() => ws.close(1012), 100); }
    }));
    const c = client(url);
    await c.connect();
    await c.close();
    await c.connect();
    expect(await until(() => sessions.length === 3, 8000)).toBe(true); // 2nd connect was dropped, then retried
  }, 15_000);

  it("calling connect() twice does not open two sockets", async () => {
    let conns = 0;
    const url = await server((ws) => { conns++; ws.on("message", (raw: any) => { if (JSON.parse(raw).type === "auth.request") ack(ws); }); });
    const c = client(url);
    await Promise.all([c.connect(), c.connect()]);
    await sleep(200);
    expect(conns).toBe(1);
  });
});
