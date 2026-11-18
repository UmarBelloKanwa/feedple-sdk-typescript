import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WebSocketServer, WebSocket } from "ws";
import { FeedpleWebSocket } from "../../src/websocket/FeedpleWebSocket.js";

describe("FeedpleWebSocket Integration", () => {
  let wss: WebSocketServer;
  let serverPort: number;

  beforeEach(async () => {
    wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => {
      wss.on("listening", () => {
        const addr = wss.address();
        if (typeof addr === "object" && addr) {
          serverPort = addr.port;
        }
        resolve();
      });
    });
  });

  afterEach(() => {
    wss.close();
  });

  it("handles auth.request handshake and session_id tracking", async () => {
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "auth.request") {
          ws.send(
            JSON.stringify({
              id: "msg-1",
              type: "auth.ack",
              payload: { session_id: "sess-12345" },
              ts: Date.now(),
              session_id: "sess-12345",
            })
          );
        }
      });
    });

    const client = new FeedpleWebSocket({
      wsUrl: `ws://127.0.0.1:${serverPort}`,
      apiKey: "sk_test_123",
      reconnectEnabled: false,
    });

    await client.connect();

    expect(client.sessionId).toBe("sess-12345");
    await client.close();
  });

  it("receives ir.request, acknowledges immediately, and sends ir.result", async () => {
    let receivedAck = false;
    let receivedResult: any = null;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "auth.request") {
          ws.send(
            JSON.stringify({
              id: "msg-1",
              type: "auth.ack",
              payload: { session_id: "sess-999" },
              ts: Date.now(),
              session_id: "sess-999",
            })
          );

          // Simulate incoming ir.request from platform
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                id: "ir-msg-1",
                type: "ir.request",
                payload: {
                  request_id: "req-001",
                  ir: { operation: "query", table: "users" },
                },
                ts: Date.now(),
                session_id: "sess-999",
              })
            );
          }, 50);
        } else if (msg.type === "ir.ack") {
          receivedAck = true;
          expect(msg.payload.request_id).toBe("req-001");
        } else if (msg.type === "ir.result") {
          receivedResult = msg.payload;
        }
      });
    });

    const client = new FeedpleWebSocket({
      wsUrl: `ws://127.0.0.1:${serverPort}`,
      apiKey: "sk_test_123",
      reconnectEnabled: false,
    });

    client.onIrRequest(async (ir) => {
      return {
        rows: [{ id: 1, name: "Alice" }],
        count: 1,
        duration_ms: 5,
      };
    });

    await client.connect();

    // Wait for IR execution roundtrip
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(receivedAck).toBe(true);
    expect(receivedResult).toEqual({
      request_id: "req-001",
      rows: [{ id: 1, name: "Alice" }],
      count: 1,
      duration_ms: 5,
      ir_version: 2,
    });

    await client.close();
  });
});
