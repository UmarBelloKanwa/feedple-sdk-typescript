import { describe, it, expect, vi, afterEach } from "vitest";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createWidgetToken } from "../../src/index.js";

const decode = (seg: string) => JSON.parse(Buffer.from(seg, "base64url").toString("utf8"));

function verify(token: string, secret: string): boolean {
  const [h, p, sig] = token.split(".");
  const expected = createHmac("sha256", secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(sig, "base64url");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

describe("createWidgetToken", () => {
  afterEach(() => vi.useRealTimers());

  it("produces a verifiable HS256 JWT with the contract claims", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-18T12:00:00Z"));
    const token = createWidgetToken({ secret: "s3cret", publicKey: "wpk_abc", subject: "admin@shop.test" });

    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
    expect(decode(parts[0])).toEqual({ alg: "HS256", typ: "JWT" });

    const iat = Math.floor(Date.parse("2026-11-18T12:00:00Z") / 1000);
    expect(decode(parts[1])).toEqual({ wpk: "wpk_abc", sub: "admin@shop.test", role: "admin", iat, exp: iat + 3600 });

    expect(verify(token, "s3cret")).toBe(true);
    expect(verify(token, "wrong")).toBe(false);
  });

  it("honours ttlSeconds and caps it at 86400", () => {
    const short = decode(createWidgetToken({ secret: "s", publicKey: "wpk_1", subject: "u1", ttlSeconds: 60 }).split(".")[1]);
    expect(short.exp - short.iat).toBe(60);
    const long = decode(createWidgetToken({ secret: "s", publicKey: "wpk_1", subject: "u1", ttlSeconds: 999999 }).split(".")[1]);
    expect(long.exp - long.iat).toBe(86400);
  });

  it("throws on empty secret / publicKey / subject", () => {
    expect(() => createWidgetToken({ secret: "", publicKey: "wpk_1", subject: "u" })).toThrow();
    expect(() => createWidgetToken({ secret: "s", publicKey: "", subject: "u" })).toThrow();
    expect(() => createWidgetToken({ secret: "s", publicKey: "wpk_1", subject: "" })).toThrow();
  });
});
