import { describe, it, expect, afterEach, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { FeedpleSDK } from "../../src/index.js";
import * as env from "../../src/env/environment.js";
import * as req from "../../src/http/request.js";
import { makeSqlite } from "../helpers/sqlite.js";

const VARS = [
  "FEEDPLE_DEV_ENV", "FEEDPLE_API_BASE_URL", "FEEDPLE_WS_URL", "FEEDPLE_TRANSPORT", "FEEDPLE_VERIFY_SSL", "FEEDPLE_CA_BUNDLE",
  "FEEDPLE_BRIDGE_PATH", "FEEDPLE_WEBHOOK_SECRET", "NODE_ENV", "APP_ENV", "ENVIRONMENT", "ENV", "APP_URL", "K_SERVICE",
  "AWS_EXECUTION_ENV", "DYNO", "RENDER", "RAILWAY_ENVIRONMENT", "VERCEL", "RENDER_EXTERNAL_URL", "RAILWAY_PUBLIC_DOMAIN",
  "VERCEL_URL", "FLY_APP_NAME", "HEROKU_APP_DEFAULT_DOMAIN_NAME",
];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  VARS.forEach((v) => delete process.env[v]);
});
afterEach(() => {
  VARS.forEach((v) => (saved[v] === undefined ? delete process.env[v] : (process.env[v] = saved[v])));
});

describe("URLs", () => {
  it("defaults to api.feedple.com", () => {
    expect(req.getApiBaseUrl()).toBe("https://api.feedple.com/api/v1");
    expect(req.getWsUrl()).toBe("wss://api.feedple.com/api/v1/tenants/ws");
  });
  it("dev env and explicit overrides", () => {
    process.env.FEEDPLE_DEV_ENV = "true";
    expect(req.getApiBaseUrl()).toBe("http://localhost:8000/api/v1");
    expect(req.getWsUrl()).toBe("ws://localhost:8000/api/v1/tenants/ws");
    process.env.FEEDPLE_API_BASE_URL = "https://x.example/api/v1/";
    process.env.FEEDPLE_WS_URL = "wss://x.example/ws";
    expect(req.getApiBaseUrl()).toBe("https://x.example/api/v1");
    expect(req.getWsUrl()).toBe("wss://x.example/ws");
  });
  it("isLocalHost / isLocalUrl", () => {
    for (const h of ["localhost", "127.0.0.1", "app.localhost", "shop.test", "::1", "0.0.0.0"]) expect(req.isLocalHost(h)).toBe(true);
    for (const h of ["example.com", ""]) expect(req.isLocalHost(h)).toBe(false);
    expect(req.isLocalUrl("http://localhost:8000/x")).toBe(true);
    expect(req.isLocalUrl("https://api.feedple.com")).toBe(false);
  });
});

describe("SSL", () => {
  it("verify defaults true; disabled by env", () => {
    expect(req.isSslVerificationEnabled()).toBe(true);
    for (const v of ["false", "0", "no", "off"]) {
      process.env.FEEDPLE_VERIFY_SSL = v;
      expect(req.isSslVerificationEnabled()).toBe(false);
    }
  });
  it("buildTlsOptions", () => {
    expect(req.buildTlsOptions({ verifySsl: false })).toEqual({ rejectUnauthorized: false });
    expect(req.buildTlsOptions({ verifySsl: true }).rejectUnauthorized).toBe(true);
  });
  it("CA bundle from env, invalid files rejected", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "fp-ca-"));
    const pem = path.join(d, "ca.pem");
    fs.writeFileSync(pem, "x");
    process.env.FEEDPLE_CA_BUNDLE = pem;
    expect(req.resolveCaBundle()).toBe(pem);
    expect(req.isValidCaFile(path.join(d, "missing.pem"))).toBe(false);
    fs.writeFileSync(path.join(d, "e.pem"), "");
    expect(req.isValidCaFile(path.join(d, "e.pem"))).toBe(false);
  });
  it("sdk verifySsl option / env", () => {
    const mk = (o: any = {}) => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, transport: "webhook", logger: () => {}, ...o });
    expect(mk().isSslVerified()).toBe(true);
    expect(mk({ verifySsl: false }).isSslVerified()).toBe(false);
    process.env.FEEDPLE_VERIFY_SSL = "false";
    expect(mk().isSslVerified()).toBe(false);
  });
});

describe("environment & transport detection", () => {
  it("defaults to production / webhook", () => {
    expect(env.isProduction()).toBe(true);
    expect(env.getDefaultTransport()).toBe("webhook");
  });
  it("NODE_ENV / APP_ENV drive dev", () => {
    process.env.NODE_ENV = "development";
    expect(env.isDevelopment()).toBe(true);
    expect(env.getDefaultTransport()).toBe("websocket");
    process.env.NODE_ENV = "production";
    expect(env.isProduction()).toBe(true);
  });
  it("FEEDPLE_DEV_ENV overrides, local APP_URL means dev", () => {
    process.env.NODE_ENV = "production";
    process.env.FEEDPLE_DEV_ENV = "true";
    expect(env.isDevelopment()).toBe(true);
    delete process.env.FEEDPLE_DEV_ENV;
    delete process.env.NODE_ENV;
    process.env.APP_URL = "http://localhost:3000";
    expect(env.isDevelopment()).toBe(true);
  });
  it("detectAppUrl / detectWebhookUrl", () => {
    expect(env.detectAppUrl("https://shop.example.com/")).toBe("https://shop.example.com");
    expect(env.detectAppUrl("http://shop.example.com")).toBe("https://shop.example.com"); // prod upgrades to https
    process.env.VERCEL_URL = "my-app.vercel.app";
    expect(env.detectAppUrl()).toBe("https://my-app.vercel.app");
    delete process.env.VERCEL_URL;
    expect(env.detectWebhookUrl(null, "https://a.com")).toBe("https://a.com/api/feedple/bridge");
    expect(env.detectWebhookUrl("hooks/x", "https://a.com")).toBe("https://a.com/hooks/x");
    expect(env.detectWebhookUrl()).toBeNull();
  });
  it("FEEDPLE_TRANSPORT override and reachability guard", () => {
    process.env.FEEDPLE_TRANSPORT = "WebSocket";
    expect(env.getDefaultTransport()).toBe("websocket");
    process.env.FEEDPLE_TRANSPORT = "webhook";
    process.env.APP_URL = "http://localhost:8080";
    expect(env.getDefaultTransport()).toBe("websocket"); // local app + cloud backend
    process.env.FEEDPLE_DEV_ENV = "true";
    expect(env.getDefaultTransport()).toBe("webhook"); // local app + local backend
  });
  it("sdk: invalid transport rejected; auto fallback to websocket without a public URL", () => {
    const mk = (o: any = {}) => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, logger: () => {}, ...o });
    expect(() => mk({ transport: "pigeon" })).toThrow(/transport/);
    expect(mk().getTransport()).toBe("websocket");
    expect(mk({ appUrl: "https://a.com" }).getTransport()).toBe("webhook");
    expect(() => new FeedpleSDK({ apiKey: "  ", db: makeSqlite().adapter })).toThrow(/API key is required/);
  });
});

// ── HTTP schema sync + secret cache against a stub server ────────────────────

describe("HTTP schema sync", () => {
  let server: http.Server;
  let base: string;
  let calls: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: any }>;
  let status = 200;
  let response: any;
  let dir: string;

  beforeEach(async () => {
    calls = [];
    status = 200;
    response = { status: "success", schema_version: 3, registered_webhook_url: "https://a.com/api/feedple/bridge", webhook_secret: "whsec_from_server" };
    server = http.createServer((rq, rs) => {
      let raw = "";
      rq.on("data", (c) => (raw += c));
      rq.on("end", () => {
        calls.push({ method: rq.method!, url: rq.url!, headers: rq.headers, body: raw ? JSON.parse(raw) : null });
        rs.statusCode = status;
        rs.setHeader("content-type", "application/json");
        rs.end(JSON.stringify(response));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-rt-"));
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });

  const mk = () =>
    new FeedpleSDK({
      apiKey: "sk_test",
      db: makeSqlite().adapter,
      identity: { allTables: true },
      transport: "webhook",
      appUrl: "https://a.com",
      runtimeDir: dir,
      logger: () => {},
    });

  it("posts schema with auth, transport and webhook url; strips sensitive columns", async () => {
    const sdk = mk();
    const r = await sdk.syncSchemaHttp({ apiBaseUrl: base });
    const c = calls[0];
    expect(c.url).toBe("/api/v1/tenants/schema");
    expect(c.headers.authorization).toBe("Bearer sk_test");
    expect(c.body.transport_mode).toBe("webhook");
    expect(c.body.webhook_url).toBe("https://a.com/api/feedple/bridge");
    expect(c.body.schema.users.columns.map((x: any) => x.name)).toEqual(["id", "name", "email"]);
    expect(r).toMatchObject({ schema_version: 3, skipped: false, registered_webhook_url: "https://a.com/api/feedple/bridge" });
  });
  it("skips unchanged schemas locally; force resends; explicit webhookUrl wins", async () => {
    const sdk = mk();
    await sdk.syncSchemaHttp({ apiBaseUrl: base });
    expect((await sdk.syncSchemaHttp({ apiBaseUrl: base })).skipped).toBe(true);
    expect(calls).toHaveLength(1);
    await sdk.syncSchemaHttp({ apiBaseUrl: base, force: true, webhookUrl: "https://b.com/h" });
    expect(calls).toHaveLength(2);
    expect(calls[1].body.webhook_url).toBe("https://b.com/h");
  });
  it("caches the returned secret to disk (0600) and reuses it", async () => {
    const sdk = mk();
    await sdk.syncSchemaHttp({ apiBaseUrl: base });
    expect(await sdk.getWebhookSecret()).toBe("whsec_from_server");
    const f = path.join(dir, "feedple-webhook-secret.json");
    expect(JSON.parse(fs.readFileSync(f, "utf-8")).webhook_secret).toBe("whsec_from_server");
    expect((fs.statSync(f).mode & 0o777).toString(8)).toBe("600");
    expect(await mk().getWebhookSecret()).toBe("whsec_from_server");
  });
  it("HTTP errors raise SchemaSyncError and do not poison the hash", async () => {
    const sdk = mk();
    status = 500;
    response = { error: "boom" };
    await expect(sdk.syncSchemaHttp({ apiBaseUrl: base })).rejects.toThrow(/status 500/);
    status = 200;
    response = { status: "success", schema_version: 1 };
    expect((await sdk.syncSchemaHttp({ apiBaseUrl: base })).skipped).toBe(false);
  });
  it("unreachable local server gives a helpful hint", async () => {
    await expect(mk().syncSchemaHttp({ apiBaseUrl: "http://127.0.0.1:1/api/v1" })).rejects.toThrow(/not reachable/);
  });
  it("fetchWebhookSecret hits /tenants/webhook/secret", async () => {
    expect(await mk().fetchWebhookSecret(base)).toBe("whsec_from_server");
    expect(calls[0].url).toBe("/api/v1/tenants/webhook/secret");
  });
  it("secret resolution order: explicit > env", async () => {
    const mkWith = (o: any = {}) =>
      new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, transport: "webhook", runtimeDir: dir, logger: () => {}, ...o });
    expect(await mkWith({ webhookSecret: "explicit" }).getWebhookSecret()).toBe("explicit");
    process.env.FEEDPLE_WEBHOOK_SECRET = "from_env";
    expect(await mkWith().getWebhookSecret()).toBe("from_env");
  });
});

describe("webhook secret cache safety", () => {
  const posix = process.platform !== "win32";
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-sec-"));
    process.env.FEEDPLE_API_BASE_URL = "http://127.0.0.1:1/api/v1"; // fetches fail fast
  });
  const mk = () => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, transport: "webhook", runtimeDir: dir, logger: () => {} });
  const cache = () => path.join(dir, "feedple-webhook-secret.json");

  it.skipIf(!posix)("rejects a world-writable cache", async () => {
    fs.writeFileSync(cache(), JSON.stringify({ webhook_secret: "ATTACKER" }));
    fs.chmodSync(cache(), 0o666);
    expect(await mk().getWebhookSecret()).toBeNull();
  });
  it.skipIf(!posix)("rejects a symlinked cache", async () => {
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, JSON.stringify({ webhook_secret: "ATTACKER" }));
    fs.symlinkSync(real, cache());
    expect(await mk().getWebhookSecret()).toBeNull();
  });
  it.skipIf(!posix)("save never follows a symlink", () => {
    const victim = path.join(dir, "victim");
    fs.writeFileSync(victim, "PRECIOUS");
    fs.symlinkSync(victim, cache());
    mk().saveWebhookSecret("whsec_x");
    expect(fs.readFileSync(victim, "utf-8")).toBe("PRECIOUS");
    expect(fs.lstatSync(cache()).isSymbolicLink()).toBe(false);
    expect(JSON.parse(fs.readFileSync(cache(), "utf-8")).webhook_secret).toBe("whsec_x");
  });
  it("a failed fetch backs off instead of refetching every request", async () => {
    expect(await mk().getWebhookSecret()).toBeNull();
    expect(fs.existsSync(cache() + ".miss")).toBe(true);
    const t = Date.now();
    expect(await mk().getWebhookSecret()).toBeNull();
    expect(Date.now() - t).toBeLessThan(500);
  });
});
