import { FeedpleDbAdapter } from "../db/adapter.js";
import { Identity, IdentityOptions } from "../auth/identity.js";

export interface FeedpleConfigOptions {
  apiKey?: string;
  db: FeedpleDbAdapter;
  identity?: Identity | IdentityOptions;
  wsUrl?: string;
  autoSync?: boolean;
  syncInterval?: number; // seconds
  reconnectEnabled?: boolean;
  maxRetries?: number | null;
  probeBeforeConnect?: boolean;
}

export class FeedpleConfig {
  public readonly apiKey: string;
  public readonly db: FeedpleDbAdapter;
  public readonly identity: Identity;
  public readonly wsUrl: string;
  public readonly autoSync: boolean;
  public readonly syncInterval: number;
  public readonly reconnectEnabled: boolean;
  public readonly maxRetries: number | null;
  public readonly probeBeforeConnect: boolean;

  constructor(options: FeedpleConfigOptions) {
    const apiKey = options.apiKey || process.env.FEEDPLE_API_KEY;
    if (!apiKey) {
      throw new Error("Feedple API key is required. Set options.apiKey or FEEDPLE_API_KEY environment variable.");
    }
    this.apiKey = apiKey;

    if (!options.db) {
      throw new Error("Feedple DB adapter is required. Pass a valid FeedpleDbAdapter instance to options.db.");
    }
    this.db = options.db;

    if (options.identity instanceof Identity) {
      this.identity = options.identity;
    } else {
      this.identity = new Identity(options.identity || {});
    }

    this.wsUrl = options.wsUrl || process.env.FEEDPLE_WS_URL || "wss://api.feedple.ai/v1/ws";
    this.autoSync = options.autoSync ?? true;
    this.syncInterval = options.syncInterval ?? 60;
    this.reconnectEnabled = options.reconnectEnabled ?? true;
    this.maxRetries = options.maxRetries ?? null;
    this.probeBeforeConnect = options.probeBeforeConnect ?? false;
  }
}
