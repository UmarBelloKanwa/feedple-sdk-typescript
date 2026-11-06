import { describe, it, expect } from "vitest";
import { buildQueryFromIr } from "../../src/ir/builder.js";
import { FeedpleSDK } from "../../src/index.js";
import { makeSqlite } from "../helpers/sqlite.js";

const base = (extra: Record<string, any> = {}) => ({ operation: "query", table: "orders", ...extra }) as any;

describe("identifier validation", () => {
  it.each(["orders; DROP TABLE x", 'a"b', "a b", "a-b", ""])("rejects table %j", (bad) => {
    expect(() => buildQueryFromIr({ operation: "query", table: bad } as any)).toThrow();
  });
  it("rejects injection in columns, aliases, joins, multi-source", () => {
    expect(() => buildQueryFromIr(base({ fields: [{ column: "id); DROP TABLE orders;--" }] }))).toThrow(/Invalid SQL identifier/);
    expect(() => buildQueryFromIr(base({ fields: [{ column: "id", alias: 'x"; --' }] }))).toThrow(/Invalid SQL identifier/);
    expect(() => buildQueryFromIr(base({ joins: [{ table: "u;x", on_left: "orders.a", on_right: "u.b" }] }))).toThrow();
    expect(() => buildQueryFromIr(base({ joins: [{ table: "u", on_left: "orders.a" }] }))).toThrow(/on_right/);
    expect(() => buildQueryFromIr(base({ multi_source_relation: [{ table: "e", entity_key: "k", timestamp_column: "t;x" }] }))).toThrow();
    expect(() => buildQueryFromIr(base({ fields: [{ column: "*; DROP TABLE x" }] }))).toThrow();
  });
  it("still allows COUNT(*), table.* and * with count", () => {
    expect(buildQueryFromIr(base({ fields: [{ column: "COUNT(*)" }] })).sql).toContain("COUNT(*)");
    expect(buildQueryFromIr(base({ fields: [{ column: "*", expression: "count", alias: "n" }] })).sql).toContain("COUNT(*)");
    expect(buildQueryFromIr(base({ fields: [{ column: "orders.*" }] })).sql).toContain('"orders".*');
  });
  it("rejects non-integer limit/offset", () => {
    expect(() => buildQueryFromIr(base({ limit: "1; DROP" }))).toThrow(/Invalid limit/);
    expect(() => buildQueryFromIr(base({ offset: -1 }))).toThrow(/Invalid offset/);
    expect(() => buildQueryFromIr(base({ limit: 1.5 }))).toThrow(/Invalid limit/);
  });
});

describe("datetime expressions", () => {
  const f = (value: string) => base({ filters: [{ column: "created_at", operator: "gte", value }] });
  it("inlines safe expressions", () => {
    const q = buildQueryFromIr(f("NOW() - INTERVAL '30 days'"), "postgres");
    expect(q.sql).toContain("NOW() - INTERVAL '30 days'");
    expect(q.params).toEqual([]);
    expect(buildQueryFromIr(f("NOW()"), "sqlite").params).toEqual([]);
    expect(buildQueryFromIr(f("CURRENT_DATE"), "sqlite").params).toEqual([]);
  });
  it("normalises INTERVAL for MySQL", () => {
    const q = buildQueryFromIr(f("CURRENT_TIMESTAMP - INTERVAL '30 days'"), "mysql");
    expect(q.sql).toContain("INTERVAL 30 DAY");
    expect(q.sql).not.toContain("days");
  });
  it("binds (does not inline) anything smuggled after a datetime prefix", () => {
    for (const evil of ["NOW(); DROP TABLE orders", "CURRENT_TIMESTAMP; DROP TABLE orders", "CURRENT_DATE OR 1=1"]) {
      const q = buildQueryFromIr(f(evil), "sqlite");
      expect(q.sql).not.toContain("DROP");
      expect(q.sql).not.toContain("OR 1=1");
      expect(q.params).toEqual([evil]);
    }
  });
});

describe("dialects", () => {
  it("quotes with backticks for MySQL, double quotes otherwise", () => {
    expect(buildQueryFromIr(base(), "mysql").sql).toBe("SELECT `orders`.* FROM `orders`");
    expect(buildQueryFromIr(base(), "sqlite").sql).toBe('SELECT "orders".* FROM "orders"');
    const ms = [{ table: "e", entity_key: "uid", timestamp_column: "ts" }];
    expect(buildQueryFromIr(base({ multi_source_relation: ms }), "mysql").sql).toContain("`uid`");
    expect(buildQueryFromIr(base({ multi_source_relation: ms }), "postgres").sql).toContain('"uid"');
  });
  it("ilike: native on postgres, LOWER() LIKE elsewhere", () => {
    const ir = base({ filters: [{ column: "name", operator: "ilike", value: "%a%" }] });
    expect(buildQueryFromIr(ir, "postgres").sql).toContain("ILIKE");
    expect(buildQueryFromIr(ir, "mysql").sql).toContain("LOWER(`name`) LIKE LOWER(?)");
    expect(buildQueryFromIr(ir, "sqlite").sql).toContain('LOWER("name") LIKE LOWER(?)');
  });
  it("OFFSET without LIMIT", () => {
    expect(buildQueryFromIr(base({ offset: 5 }), "mysql").sql).toContain("LIMIT 18446744073709551615 OFFSET ?");
    expect(buildQueryFromIr(base({ offset: 5 }), "sqlite").sql).toContain("LIMIT -1 OFFSET ?");
    expect(buildQueryFromIr(base({ offset: 5 }), "postgres").sql).toMatch(/ OFFSET \$1$/);
  });
  it("ignores empty limit/offset strings and blank group/order entries", () => {
    const q = buildQueryFromIr(base({ limit: "", offset: "", order_by: ["", "  "], group_by: [""] }), "sqlite");
    expect(q.sql).toBe('SELECT "orders".* FROM "orders"');
  });
  it("postgres placeholders are numbered", () => {
    const q = buildQueryFromIr(base({ filters: [{ column: "a", operator: "eq", value: 1 }, { column: "b", operator: "in", value: [2, 3] }], limit: 5 }), "postgres");
    expect(q.sql).toContain('"a" = $1 AND "b" IN ($2, $3)');
    expect(q.sql).toMatch(/LIMIT \$4$/);
  });
});

describe("executes against a real SQLite database", () => {
  const sdk = () => new FeedpleSDK({ apiKey: "k", db: makeSqlite().adapter, identity: { allowedTables: ["users"] }, transport: "webhook", logger: () => {} });

  it("select-all, filters, order, limit/offset, ilike", async () => {
    const s = sdk();
    expect((await s.executeIr({ operation: "query", table: "users", order_by: ["id DESC"] })).rows.map((r) => r.name)).toEqual(["Bob", "Alice"]);
    expect((await s.executeIr({ operation: "query", table: "users", filters: [{ column: "name", operator: "ilike", value: "%ali%" }] })).count).toBe(1);
    expect((await s.executeIr({ operation: "query", table: "users", order_by: ["id"], limit: 1, offset: 1 })).rows[0].name).toBe("Bob");
    expect((await s.executeIr({ operation: "query", table: "users", order_by: ["id"], offset: 1 })).rows[0].name).toBe("Bob");
  });
  it("RBAC denies other tables; injected value stays data", async () => {
    const s = sdk();
    await expect(s.executeIr({ operation: "query", table: "secrets" })).rejects.toThrow(/Access denied to table: secrets/);
    const r = await s.executeIr({ operation: "query", table: "users", filters: [{ column: "name", operator: "eq", value: "x'; DROP TABLE users;--" }] });
    expect(r.rows).toEqual([]);
    expect((await s.executeIr({ operation: "query", table: "users" })).count).toBe(2); // table intact
  });
  it("datetime expression executes in SQLite", async () => {
    const r = await sdk().executeIr({
      operation: "query", table: "users", fields: [{ column: "COUNT(*)", alias: "n" }],
      filters: [{ column: "id", operator: "gte", value: "CURRENT_DATE" }],
    });
    expect(r.rows).toHaveLength(1);
  });
});
