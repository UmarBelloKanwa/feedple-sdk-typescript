# Feedple TypeScript / Node.js SDK (`feedple-sdk`)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5+-blue.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.0.0-green.svg)](https://nodejs.org/)

Official Feedple SDK for Node.js / TypeScript. Connects database engines to the Feedple AI platform with automated schema synchronization, row-based access control (RBAC), and intermediate representation (IR) query execution.

---

## Features

- **Database Engine Parity**: Native adapters for **PostgreSQL** (`PgAdapter`), **MySQL** (`MysqlAdapter`), and **SQLite** (`SqliteAdapter`).
- **Two Transports**: `webhook` (stateless signed HTTP bridge, ideal for production/serverless) and `websocket` (persistent outbound connection, ideal for local development). Auto-detected, or set explicitly.
- **Automated Schema Synchronization**: Periodically inspects permitted database tables, computes key-sorted SHA-256 schema hashes, strips sensitive columns, and uploads schema changes over HTTPS.
- **Sensitive Column Protection**: Automatically filters out security-sensitive columns (`password`, `token`, `secret`, `hash`, `salt`, `ssn`, `credit_card`) case-insensitively before transmitting schema definitions.
- **RBAC Policy Security**: Enforces table-level access control (`allowedTables` or `allTables`) for incoming platform IR execution requests.
- **IR Execution Engine**: Translates structured platform query payloads into safe, parameterized SQL queries with dialect-specific quoting and placeholders (backticks and `?` for MySQL, `"` and `$1, $2` for Postgres, `"` and `?` for SQLite). Identifiers are validated and datetime expressions are strictly allow-listed.
- **Resilient WebSocket Protocol**: `auth.request` handshake with 5s timeout, 10s ping heartbeat with silent-connection detection, automatic reconnect with session resumption (`session_id`), 429 back-off, and an optional HTTP pre-flight probe.
- **TLS Control**: Custom CA bundle support and `verifySsl` toggle.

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
| `transport` | `"webhook" \| "websocket"` | auto-detected | See [Transports](#transports). |
| `webhookSecret` | `string` | `FEEDPLE_WEBHOOK_SECRET` / cache / auto-fetch | HMAC signing secret(s), comma-separated for rotation. |
| `appUrl` | `string` | `APP_URL` / cloud env vars | Public base URL of your app, used to register the webhook. |
| `bridgePath` | `string` | `/api/feedple/bridge` | Webhook path (or `FEEDPLE_BRIDGE_PATH`). |
| `verifySsl` | `boolean` | `FEEDPLE_VERIFY_SSL` (true) | Verify TLS certificates. |
| `caBundlePath` | `string` | auto-detected | Custom CA bundle. |
| `runtimeDir` | `string` | `os.tmpdir()` | Where the webhook secret cache lives. |
| `logger` | `(level, message) => void` | warnings/errors to console | Log sink; pass `() => {}` to silence. |
| `wsUrl` | `string` | `wss://api.feedple.com/api/v1/tenants/ws` | WebSocket URL (or `FEEDPLE_WS_URL`). |
| `autoSync` | `boolean` | `true` | Sync the schema over HTTPS on `connect()` and every `syncInterval` seconds. |
| `syncInterval` | `number` | `60` | Schema sync interval in seconds. |
| `reconnectEnabled` | `boolean` | `true` | Enables automatic WebSocket reconnection on disconnect. |
| `maxRetries` | `number \| null` | `null` | Maximum reconnection attempts (unlimited if null). |
| `probeBeforeConnect`| `boolean` | `false` | Runs an HTTP GET probe check before opening the WebSocket. |

---

## Transports

| Transport | Best for | How queries arrive |
| :--- | :--- | :--- |
| `webhook` | Production servers, serverless | Feedple POSTs a signed request to your app; no socket |
| `websocket` | Local development, apps with no public URL | SDK holds an outbound WebSocket open |

**Auto-detection** (when `transport` is omitted): `FEEDPLE_TRANSPORT` if set; otherwise `websocket` in development (`FEEDPLE_DEV_ENV`, `NODE_ENV`/`APP_ENV` = `development|local|test`, or a localhost `APP_URL`) and `webhook` in production. Two safety nets force `websocket`: a **local app talking to the cloud backend** (Feedple cannot reach `localhost`), and a **production default with no detectable public URL** (set `appUrl` or `APP_URL` to use webhooks).

Schema sync always goes over HTTPS in both modes; the transport is reported so the backend routes queries correctly.

### Webhook transport

```typescript
const sdk = new FeedpleSDK({
  apiKey: process.env.FEEDPLE_API_KEY,
  db: new PgAdapter(pgClient),
  identity: { allowedTables: ["users", "orders"] },
  transport: "webhook",
  appUrl: "https://myapp.example.com",
});
await sdk.connect(); // verifies the DB and syncs the schema (registers your webhook URL)

// Express: capture the RAW body — the signature covers the exact bytes.
app.post("/api/feedple/bridge", express.raw({ type: "*/*" }), async (req, res) => {
  const result = await sdk.handleWebhook(req.body, req.headers);
  res.status(result.status_code).type("json").send(safeStringify(result.body));
});
```

`handleWebhook` verifies `X-Feedple-Signature: t=<ts>,v1=<hmac>` (HMAC-SHA256 over `"<ts>.<raw body>"`, 300 s replay window, constant-time compare, secret rotation), executes the IR, and returns `{ status_code, body }`:

| Status | `body.code` | Meaning |
| :--- | :--- | :--- |
| 200 | – | `status: "success"` with `rows`, `count`, `duration_ms`, `request_id` |
| 200 | `POLICY_VIOLATION` / `EXECUTION_ERROR` | Query rejected or failed |
| 400 | `INVALID_JSON` / `INVALID_PAYLOAD` | Body is not a JSON object |
| 401 | `UNAUTHORIZED` | Missing/invalid signature or no secret configured |
| 422 | `MISSING_IR` | No `ir` object in the payload |

The signing secret is resolved from `webhookSecret` → `FEEDPLE_WEBHOOK_SECRET` → a `0600` cache file in `runtimeDir` (symlinks and group/world-writable files are ignored) → auto-fetched with your API key, with a 60 s back-off after failures.

### Environment variables

| Variable | Purpose |
| :--- | :--- |
| `FEEDPLE_DEV_ENV` | `true` targets a local backend (`localhost:8000`) |
| `FEEDPLE_API_BASE_URL` / `FEEDPLE_WS_URL` | Override endpoints |
| `FEEDPLE_TRANSPORT` | Force `webhook` or `websocket` |
| `FEEDPLE_WEBHOOK_SECRET` | Webhook signing secret(s) |
| `FEEDPLE_BRIDGE_PATH` | Webhook path |
| `FEEDPLE_VERIFY_SSL` | `false` disables TLS verification (local testing only) |
| `FEEDPLE_CA_BUNDLE` | Custom CA bundle (also honours `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`) |

### Manual sync and lifecycle

```typescript
const result = await sdk.syncSchemaHttp({ force: true });
// { status, schema_version, skipped, tables_count, registered_webhook_url, webhook_secret }

await sdk.close(); // alias: sdk.stop() — closes the socket gracefully and stops timers
```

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
