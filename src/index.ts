// Core Client & Config
export { FeedpleSDK, SchemaSyncResult, IrResult, IR_VERSION } from "./client/FeedpleSDK.js";
export { createWidgetToken, CreateWidgetTokenOptions } from "./auth/widgetToken.js";
export { FeedpleConfig, FeedpleConfigOptions } from "./client/config.js";

// Auth & Policy
export { Identity, IdentityOptions } from "./auth/identity.js";
export { PolicyEngine } from "./auth/policy.js";

// Database Adapters
export {
  FeedpleDbAdapter,
  EngineType,
  TableDetail,
  ColumnDetail,
  ForeignKeyDetail,
  IndexDetail,
  UniqueConstraintDetail,
} from "./db/adapter.js";
export { PgAdapter, PgQueryable } from "./db/pg.js";
export { MysqlAdapter, MysqlQueryable } from "./db/mysql.js";
export { SqliteAdapter, SqliteQueryable } from "./db/sqlite.js";

// Schema Services
export { getSchema } from "./schema/inspector.js";
export {
  sortObjectKeys,
  normalizeSchema,
  generateSchemaHash,
  shouldSyncSchema,
} from "./schema/normalizer.js";
export { filterSensitiveColumns, SENSITIVE_COLUMNS } from "./schema/sensitive.js";

// IR & SQL Compiler
export { buildQueryFromIr } from "./ir/builder.js";
export {
  IrPayload,
  IrField,
  IrJoin,
  IrFilter,
  IrFilterGroup,
  IrMultiSourceRelation,
  IrGroupKey,
  IrRelationAggregate,
  IrRelationAggregateItem,
  IrThenAggregate,
  IrThenAggregateReducer,
  CompiledQuery,
} from "./ir/types.js";
export { SQLCompiler } from "./compiler/SQLCompiler.js";

// Webhook transport
export { WebhookBridge, verifySignature, SignatureResult, BridgeResponse } from "./webhook/bridge.js";

// Environment / transport detection & HTTP config
export {
  getDefaultTransport,
  detectAppUrl,
  detectWebhookUrl,
  isDevelopment,
  isProduction,
  isWebhookReachable,
  TransportMode,
} from "./env/environment.js";
export {
  getApiBaseUrl,
  getWsUrl,
  resolveCaBundle,
  isSslVerificationEnabled,
  FEEDPLE_API_BASE_URL,
  FEEDPLE_WS_URL,
  DEFAULT_BRIDGE_PATH,
} from "./http/request.js";
export { SDK_VERSION } from "./version.js";

// WebSocket Protocol
export { FeedpleWebSocket, FeedpleWebSocketOptions, IrHandler, LogFn, LogLevel, shouldStopOnAuthError } from "./websocket/FeedpleWebSocket.js";
export { makeMessage, WebSocketMessage } from "./websocket/messages.js";

// Serialization & Errors
export { safeReplacer, safeStringify } from "./serialization/json.js";
export {
  FeedpleError,
  AuthError,
  IrExecutionError,
  SchemaSyncError,
} from "./errors/errors.js";
