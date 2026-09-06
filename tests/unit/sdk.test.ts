import { describe, it, expect, beforeEach, afterEach } from "vitest";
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

  it("connects, inspects schema, filters sensitive password column, and sends schema messages over WebSocket", async () => {
    const db = new MemoryDbAdapter();
    const sdk = new FeedpleSDK({
      apiKey: "sk_live_test_key_123",
      db,
      identity: { allowedTables: ["users", "orders"], allTables: false },
      wsUrl: `ws://127.0.0.1:${serverPort}`,
      autoSync: false,
      reconnectEnabled: false,
    });

    await sdk.connect();
    await sdk.syncSchema();

    // Allow WebSocket messages to be received by mock server
    await new Promise((resolve) => setTimeout(resolve, 50));

    const types = sentMessages.map((m) => m.type);
    expect(types).toContain("auth.request");
    expect(types).toContain("schema.inspecting");
    expect(types).toContain("schema.started");
    expect(types).toContain("schema.progress");
    expect(types).toContain("schema.data");
    expect(types).toContain("schema.completed");

    // Verify password column was stripped from schema.data
    const schemaDataMsg = sentMessages.find((m) => m.type === "schema.data");
    expect(schemaDataMsg).toBeDefined();
    const userColumns = schemaDataMsg.payload.data.users.columns;
    const pwdCol = userColumns.find((c: any) => c.name === "password");
    expect(pwdCol).toBeUndefined();

    await sdk.close();
  });
});
