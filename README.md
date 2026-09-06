# Feedple TypeScript / Node.js SDK (`feedple-sdk`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5+-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0.0-green.svg)](https://nodejs.org/)

Official Feedple SDK for Node.js / TypeScript. Connects database engines to the Feedple AI platform with automated schema synchronization, row-based access control (RBAC), and intermediate representation (IR) query execution.

---

## Features

- **Database Engine Parity**: Native adapters for **PostgreSQL** (`PgAdapter`), **MySQL** (`MysqlAdapter`), and **SQLite** (`SqliteAdapter`).
- **Automated Schema Synchronization**: Periodically inspects permitted database tables, computes key-sorted SHA-256 schema hashes, strips sensitive columns, and streams schema changes over WebSocket.
- **Sensitive Column Protection**: Automatically filters out security-sensitive columns (`password`, `token`, `secret`, `hash`, `salt`, `ssn`, `credit_card`) case-insensitively before transmitting schema definitions.
- **RBAC Policy Security**: Enforces table-level access control (`allowedTables` or `allTables`) for incoming platform IR execution requests.
- **IR Execution Engine**: Translates structured platform query payloads into safe, parameterized SQL queries with dialect-specific placeholders (`$1, $2` for Postgres, `?, ?` for MySQL/SQLite).
- **Persistent WebSocket Protocol**: Robust WebSocket connection with `auth.request` handshake, 10s ping/pong heartbeat, automatic session resumption (`session_id`), and optional HTTP pre-flight probe.

---

## Installation

```bash
npm install feedple-sdk
```

Depending on your database engine, install the optional driver package:

```bash
# For PostgreSQL
npm install pg

# For MySQL
npm install mysql2

# For SQLite
npm install better-sqlite3
```

---

## Quick Start

### 1. PostgreSQL Example

```typescript
import { FeedpleSDK, PgAdapter } from "feedple-sdk";
import { Client } from "pg";

const pgClient = new Client({
  connectionString: process.env.DATABASE_URL,
});
await pgClient.connect();

const sdk = new FeedpleSDK({
  apiKey: process.env.FEEDPLE_API_KEY,
  db: new PgAdapter(pgClient),
  identity: {
    allowedTables: ["users", "orders", "products"],
    allTables: false,
  },
  autoSync: true,
  syncInterval: 60, // seconds
});

await sdk.connect();
console.log("Connected to Feedple AI platform");
```

### 2. MySQL Example

```typescript
import { FeedpleSDK, MysqlAdapter } from "feedple-sdk";
import mysql from "mysql2/promise";

const mysqlPool = mysql.createPool(process.env.DATABASE_URL);

const sdk = new FeedpleSDK({
  apiKey: process.env.FEEDPLE_API_KEY,
  db: new MysqlAdapter(mysqlPool),
  identity: { allTables: true },
});

await sdk.connect();
```

### 3. SQLite Example

```typescript
import { FeedpleSDK, SqliteAdapter } from "feedple-sdk";
import Database from "better-sqlite3";

const sqliteDb = new Database("app.db");

const sdk = new FeedpleSDK({
  apiKey: process.env.FEEDPLE_API_KEY,
  db: new SqliteAdapter(sqliteDb),
  identity: { allowedTables: ["orders", "items"] },
});

await sdk.connect();
```

---

## Configuration Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `apiKey` | `string` | `process.env.FEEDPLE_API_KEY` | Your Feedple API key. |
| `db` | `FeedpleDbAdapter` | **(Required)** | Instance of `PgAdapter`, `MysqlAdapter`, or `SqliteAdapter`. |
| `identity` | `IdentityOptions \| Identity` | `{ allTables: false, allowedTables: [] }` | Tenant identity defining table access permissions. |
| `wsUrl` | `string` | `wss://api.feedple.ai/v1/ws` | Feedple WebSocket endpoint URL. |
| `autoSync` | `boolean` | `true` | Enables periodic automated schema inspection and sync. |
| `syncInterval` | `number` | `60` | Schema sync interval in seconds. |
| `reconnectEnabled` | `boolean` | `true` | Enables automatic WebSocket reconnection on disconnect. |
| `maxRetries` | `number \| null` | `null` | Maximum reconnection attempts (unlimited if null). |
| `probeBeforeConnect`| `boolean` | `false` | Runs an HTTP GET probe check before opening the WebSocket. |

---

## Testing & Build Commands

```bash
# Run TypeScript type check
npm run typecheck

# Run Vitest unit & integration test suite
npm run test

# Build ESM, CJS, and .d.ts declarations to dist/
npm run build
```

---

## License

MIT License. See [LICENSE](LICENSE) for details.
