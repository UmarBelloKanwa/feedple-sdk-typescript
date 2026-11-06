import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as http from "node:http";
import { WebSocketServer } from "ws";
import { FeedpleSDK } from "../../src/client/FeedpleSDK.js";
import { FeedpleDbAdapter, TableDetail } from "../../src/db/adapter.js";

class MemoryDbAdapter implements FeedpleDbAdapter {
  public readonly engineType = "sqlite" as const;
  public data: Record<string, any[]> = {
    users: [
      { id: 1, name: "Alice", email: "alice@example.com", password: "hash123_secret" },
      { id: 2, name: "Bob", email: "bob@example.com", password: "hash456_secret" },
    ],
    orders: [
      { id: 101, user_id: 1, total: 150 },
    ],
  };

  public async query<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]> {
    if (sql.includes('FROM "users"')) {
      return this.data.users as any as T[];
    }
    if (sql.includes('FROM "orders"')) {
      return this.data.orders as any as T[];
    }
    return [];
  }

  public async inspectSchema(allowedTables: string[] = [], allTables: boolean = false): Promise<Record<string, TableDetail>> {
    return {
      users: {
        columns: [
          { name: "id", type: "INTEGER", nullable: false, default: null },
          { name: "name", type: "VARCHAR", nullable: false, default: null },
          { name: "email", type: "VARCHAR", nullable: false, default: null },
          { name: "password", type: "VARCHAR", nullable: true, default: null },
        ],
        primary_key: ["id"],
        foreign_keys: [],
        indexes: [],
        unique_constraints: [],
      },
      orders: {
        columns: [
          { name: "id", type: "INTEGER", nullable: false, default: null },
          { name: "user_id", type: "INTEGER", nullable: false, default: null },
          { name: "total", type: "NUMERIC", nullable: false, default: null },
        ],
        primary_key: ["id"],
        foreign_keys: [],
        indexes: [],
        unique_constraints: [],
      },
    };
  }
}

describe("FeedpleSDK End-to-End Client", () => {
  let wss: WebSocketServer;
  let serverPort: number;
  let sentMessages: any[] = [];

  beforeEach(async () => {
    sentMessages = [];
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

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        sentMessages.push(msg);

        if (msg.type === "auth.request") {
          ws.send(
            JSON.stringify({
              id: "auth-ack-1",
              type: "auth.ack",
              payload: { session_id: "test-session-42" },
              ts: Date.now(),
              session_id: "test-session-42",
            })
          );
        }
      });
    });
  });

  afterEach(() => {
    wss.close();
  });

  it("connects over WebSocket, syncs the schema over HTTP (password stripped), and sends only status messages on the socket", async () => {
    const posts: Array<{ url: string; auth: string | undefined; body: any }> = [];
    const api = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        posts.push({ url: req.url!, auth: req.headers.authorization, body: JSON.parse(raw) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "success", schema_version: 1 }));
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const apiPort = (api.address() as any).port;
    process.env.FEEDPLE_API_BASE_URL = `http://127.0.0.1:${apiPort}/api/v1`;

    try {
      const db = new MemoryDbAdapter();
      const sdk = new FeedpleSDK({
        apiKey: "sk_live_test_key_123",
        db,
        identity: { allowedTables: ["users", "orders"], allTables: false },
        wsUrl: `ws://127.0.0.1:${serverPort}`,
        transport: "websocket",
        autoSync: false,
        reconnectEnabled: false,
        logger: () => {},
      });

      await sdk.connect();
      await sdk.syncSchema();
      await sdk.syncSchema(); // second call: unchanged locally -> status over WS, no 2nd POST
      await new Promise((resolve) => setTimeout(resolve, 50));

      const types = sentMessages.map((m) => m.type);
      expect(types).toContain("auth.request");
      expect(types).toContain("schema.inspecting");
      expect(types).toContain("schema.unchanged");
      // Schema never travels over the socket any more
      expect(types).not.toContain("schema.data");

      expect(posts).toHaveLength(1);
      expect(posts[0].url).toBe("/api/v1/tenants/schema");
      expect(posts[0].auth).toBe("Bearer sk_live_test_key_123");
      expect(posts[0].body.transport_mode).toBe("websocket");
      const userColumns = posts[0].body.schema.users.columns;
      expect(userColumns.find((c: any) => c.name === "password")).toBeUndefined();

      await sdk.close();
    } finally {
      delete process.env.FEEDPLE_API_BASE_URL;
      await new Promise((r) => api.close(r));
    }
  });
});
