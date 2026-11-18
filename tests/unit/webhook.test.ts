import { describe, it, expect, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import { FeedpleSDK, verifySignature } from "../../src/index.js";
import { makeSqlite } from "../helpers/sqlite.js";

const SECRET = "whsec_test_secret_key_1234567890";
const sign = (body: string, secret = SECRET, ts = Math.floor(Date.now() / 1000)) =>
  `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;

describe("verifySignature", () => {
  it("accepts a valid signature (string and Buffer bodies)", () => {
    const body = '{"a":1}';
    expect(verifySignature(body, sign(body), SECRET).valid).toBe(true);
    expect(verifySignature(Buffer.from(body), sign(body), SECRET).valid).toBe(true);
  });
  it("rejects wrong secret, tampered body, missing secret/header, malformed header", () => {
    expect(verifySignature("x", sign("x", "other"), SECRET).reason).toBe("Invalid webhook signature");
    expect(verifySignature("tampered", sign("original"), SECRET).valid).toBe(false);
    expect(verifySignature("x", sign("x"), null).reason).toMatch(/not configured/);
    expect(verifySignature("x", null, SECRET).reason).toMatch(/Missing/);
    expect(verifySignature("x", "garbage", SECRET).reason).toMatch(/Malformed/);
    expect(verifySignature("x", "t=abc,v1=ff", SECRET).reason).toMatch(/Invalid timestamp/);
  });
  it("rejects replays outside the tolerance window", () => {
    const r = verifySignature("x", sign("x", SECRET, Math.floor(Date.now() / 1000) - 10_000), SECRET);
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/tolerance/);
  });
  it("supports secret rotation (comma string and array)", () => {
    expect(verifySignature("x", sign("x", "old"), "new, old").valid).toBe(true);
    expect(verifySignature("x", sign("x", "old"), ["new", "old"]).valid).toBe(true);
  });
  it("never throws on crafted input", () => {
    const now = Math.floor(Date.now() / 1000);
    for (const hdr of ["t=Infinity,v1=aa", "t=1e999,v1=aa", "t=NaN,v1=aa", `t=${now},v1=é☃`, `t=${now},v1=`, "\u0000", ",,,", "=,="]) {
      expect(() => verifySignature("x", hdr, SECRET)).not.toThrow();
      expect(verifySignature("x", hdr, SECRET).valid).toBe(false);
    }
    // wrong-length signature must not hit timingSafeEqual's length throw
    expect(verifySignature("x", `t=${now},v1=abcd`, SECRET).reason).toBe("Invalid webhook signature");
  });
});

describe("WebhookBridge via sdk.handleWebhook", () => {
  let sdk: FeedpleSDK;
  beforeEach(() => {
    const { adapter } = makeSqlite();
    sdk = new FeedpleSDK({
      apiKey: "k",
      db: adapter,
      identity: { allowedTables: ["users"] },
      transport: "webhook",
      webhookSecret: SECRET,
      logger: () => {},
    });
  });
  const call = (payload: unknown, extra: Record<string, string> = {}, signIt = true) => {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    return sdk.handleWebhook(body, { ...(signIt ? { "X-Feedple-Signature": sign(body) } : {}), ...extra });
  };

  it("runs in stateless mode", () => {
    expect(sdk.getTransport()).toBe("webhook");
  });
  it("executes a signed IR and returns rows", async () => {
    const r = await call({ request_id: "r1", ir: { operation: "query", table: "users", order_by: ["id"] } });
    expect(r.status_code).toBe(200);
    expect(r.body.status).toBe("success");
    expect(r.body.count).toBe(2);
    expect(r.body.request_id).toBe("r1");
    expect(r.body.rows[0].name).toBe("Alice");
    expect(r.body.data).toEqual(r.body.rows);
    expect(r.body.ir_version).toBe(2);
  });
  it("reports an aggregate scalar as the count, not the row count", async () => {
    const ir = { operation: "query", table: "users", fields: [{ column: "id", expression: "count", alias: "n" }] };
    expect((await call({ request_id: "r", ir })).body.count).toBe(2);
    const star = { operation: "query", table: "users", fields: [{ column: "COUNT(*)", alias: "n" }] };
    expect((await call({ request_id: "r", ir: star })).body.count).toBe(2);
  });
  it("401 when unsigned / bad signature", async () => {
    const r = await call({ ir: {} }, {}, false);
    expect(r.status_code).toBe(401);
    expect(r.body.code).toBe("UNAUTHORIZED");
  });
  it("accepts CGI-style HTTP_ headers", async () => {
    const body = JSON.stringify({ request_id: "r", ir: { operation: "query", table: "users" } });
    expect((await sdk.handleWebhook(body, { HTTP_X_FEEDPLE_SIGNATURE: sign(body) })).status_code).toBe(200);
  });
  it("400 for invalid JSON / non-object, 422 for missing IR", async () => {
    expect((await call("{not json")).body.code).toBe("INVALID_JSON");
    expect((await call("[1,2]")).body.code).toBe("INVALID_PAYLOAD");
    const r = await call({ request_id: "r" });
    expect(r.status_code).toBe(422);
    expect(r.body.code).toBe("MISSING_IR");
  });
  it("POLICY_VIOLATION for a denied table; EXECUTION_ERROR for bad IR", async () => {
    expect((await call({ request_id: "r", ir: { operation: "query", table: "secrets" } })).body.code).toBe("POLICY_VIOLATION");
    expect((await call({ request_id: "r", ir: { operation: "nope", table: "users" } })).body.code).toBe("EXECUTION_ERROR");
  });
  it("falls back to the X-Feedple-Request-Id header", async () => {
    const body = JSON.stringify({ ir: {} });
    const r = await sdk.handleWebhook(body, { "X-Feedple-Signature": sign(body), "X-Feedple-Request-Id": "hdr-1" });
    expect(r.body.request_id).toBe("hdr-1");
  });
  it("never throws on crafted signature headers", async () => {
    for (const hdr of ["t=Infinity,v1=aa", "t=1,v1=é", "\u0000", "t=,v1=", ",,,"]) {
      expect((await sdk.handleWebhook("{}", { "X-Feedple-Signature": hdr })).status_code).toBe(401);
    }
  });
});

describe("input robustness", () => {
  const mk = () => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, identity: { allTables: true }, transport: "webhook", webhookSecret: SECRET, logger: () => {} });

  it("a parsed (non-raw) body is rejected with 400, never thrown", async () => {
    const obj = { request_id: "r", ir: {} };
    const r = await mk().handleWebhook(obj as any, { "x-feedple-signature": sign(JSON.stringify(obj)) });
    expect(r.status_code).toBe(400);
    expect(r.body.code).toBe("INVALID_BODY");
    expect(verifySignature(obj as any, sign("x"), SECRET).valid).toBe(false);
  });
  it("undefined headers / header values don't throw", async () => {
    expect((await mk().handleWebhook("{}", undefined as any)).status_code).toBe(401);
    expect((await mk().handleWebhook("{}", { "x-feedple-signature": undefined })).status_code).toBe(401);
  });
  it("timestamps must be plain digits (no hex / float / signs)", () => {
    for (const t of ["0x10", "1.7e9", "-5", "+5", "5 5"]) {
      expect(verifySignature("x", `t=${t},v1=aa`, SECRET).reason).toMatch(/Invalid timestamp/);
    }
  });
});

describe("count semantics", () => {
  const mk = () => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, identity: { allTables: true }, transport: "webhook", logger: () => {} });
  const one = { column: "id", operator: "eq", value: 1 };

  it("one row of one numeric column is NOT a count", async () => {
    const r = await mk().executeIr({ operation: "query", table: "users", fields: [{ column: "id" }], filters: [one] });
    expect(r.rows).toEqual([{ id: 1 }]);
    expect(r.count).toBe(1); // used to report 1 only by luck; id=2 reported 2
    const r2 = await mk().executeIr({ operation: "query", table: "users", fields: [{ column: "id" }], filters: [{ column: "id", operator: "eq", value: 2 }] });
    expect(r2.count).toBe(1);
  });
  it("a numeric-looking string column is not a count either", async () => {
    const { adapter, exec } = makeSqlite();
    exec("CREATE TABLE zips (z TEXT); INSERT INTO zips VALUES ('12345')");
    const s = new FeedpleSDK({ apiKey: "k", db: adapter, identity: { allTables: true }, transport: "webhook", logger: () => {} });
    expect((await s.executeIr({ operation: "query", table: "zips", fields: [{ column: "z" }] })).count).toBe(1);
  });
  it("a lone COUNT reports its value", async () => {
    const s = mk();
    expect((await s.executeIr({ operation: "query", table: "users", fields: [{ column: "id", expression: "count" }] })).count).toBe(2);
    expect((await s.executeIr({ operation: "query", table: "users", fields: [{ column: "COUNT(*)" }] })).count).toBe(2);
  });
  it("COUNT with GROUP BY, or SUM, is just the row count", async () => {
    const s = mk();
    const g = await s.executeIr({ operation: "query", table: "users", fields: [{ column: "id", expression: "count" }], group_by: ["name"], filters: [one] });
    expect(g.count).toBe(1);
    expect((await s.executeIr({ operation: "query", table: "users", fields: [{ column: "id", expression: "sum" }] })).count).toBe(1);
  });
});
