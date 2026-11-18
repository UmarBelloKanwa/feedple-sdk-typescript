import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { buildQueryFromIr } from "../../src/ir/builder.js";
import { IrPayload } from "../../src/ir/types.js";
import { PolicyEngine } from "../../src/auth/policy.js";
import { Identity } from "../../src/auth/identity.js";
import { FeedpleSDK } from "../../src/client/FeedpleSDK.js";
import { SqliteAdapter } from "../../src/db/sqlite.js";

type Dialect = "postgres" | "mysql" | "sqlite";

// ── Contract tables (docs/contracts-ir-v2-widget-charts.md §1.1), `c` = quoted qualified column ──
const BUCKETS: Record<string, Record<Dialect, string>> = {
  hour: { postgres: "date_trunc('hour', c)", mysql: "DATE_FORMAT(c, '%Y-%m-%d %H:00:00')", sqlite: "strftime('%Y-%m-%d %H:00:00', c)" },
  day: { postgres: "date_trunc('day', c)", mysql: "DATE(c)", sqlite: "date(c)" },
  week: {
    postgres: "date_trunc('week', c)",
    mysql: "DATE_SUB(DATE(c), INTERVAL WEEKDAY(c) DAY)",
    sqlite: "date(c, '-' || ((CAST(strftime('%w', c) AS INTEGER) + 6) % 7) || ' days')",
  },
  month: { postgres: "date_trunc('month', c)", mysql: "DATE_FORMAT(c, '%Y-%m-01')", sqlite: "strftime('%Y-%m-01', c)" },
  quarter: {
    postgres: "date_trunc('quarter', c)",
    mysql: "MAKEDATE(YEAR(c), 1) + INTERVAL (QUARTER(c) - 1) QUARTER",
    sqlite: "printf('%04d-%02d-01', CAST(strftime('%Y', c) AS INTEGER), ((CAST(strftime('%m', c) AS INTEGER) - 1) / 3) * 3 + 1)",
  },
  year: { postgres: "date_trunc('year', c)", mysql: "DATE_FORMAT(c, '%Y-01-01')", sqlite: "strftime('%Y-01-01', c)" },
};
const PARTS: Record<string, Record<Dialect, string>> = {
  hour_of_day: { postgres: "CAST(EXTRACT(HOUR FROM c) AS INTEGER)", mysql: "HOUR(c)", sqlite: "CAST(strftime('%H', c) AS INTEGER)" },
  day_of_week: {
    postgres: "CAST(EXTRACT(ISODOW FROM c) AS INTEGER)",
    mysql: "(WEEKDAY(c) + 1)",
    sqlite: "((CAST(strftime('%w', c) AS INTEGER) + 6) % 7 + 1)",
  },
  month_of_year: { postgres: "CAST(EXTRACT(MONTH FROM c) AS INTEGER)", mysql: "MONTH(c)", sqlite: "CAST(strftime('%m', c) AS INTEGER)" },
  quarter_of_year: {
    postgres: "CAST(EXTRACT(QUARTER FROM c) AS INTEGER)",
    mysql: "QUARTER(c)",
    sqlite: "((CAST(strftime('%m', c) AS INTEGER) + 2) / 3)",
  },
};
const COL: Record<Dialect, string> = { postgres: '"orders"."created_at"', mysql: "`orders`.`created_at`", sqlite: '"orders"."created_at"' };
const Q = (d: Dialect, n: string) => (d === "mysql" ? `\`${n}\`` : `"${n}"`);
const sub = (tpl: string, d: Dialect) => tpl.replace(/\bc\b/g, COL[d]);

describe("IR v2 group_keys", () => {
  for (const d of ["postgres", "mysql", "sqlite"] as Dialect[]) {
    for (const [interval, row] of Object.entries(BUCKETS)) {
      it(`date_bucket ${interval} on ${d}`, () => {
        const res = buildQueryFromIr(
          { operation: "query", table: "orders", fields: [{ column: "orders.id", expression: "count", alias: "n" }],
            group_keys: [{ type: "date_bucket", column: "orders.created_at", interval, alias: "bucket" }] },
          d
        );
        const e = sub(row[d], d);
        expect(res.sql).toBe(`SELECT COUNT(${Q(d, "orders")}.${Q(d, "id")}) AS ${Q(d, "n")}, ${e} AS ${Q(d, "bucket")} FROM ${Q(d, "orders")} GROUP BY ${e}`);
        expect(res.params).toEqual([]);
      });
    }
    for (const [part, row] of Object.entries(PARTS)) {
      it(`date_part ${part} on ${d}`, () => {
        const res = buildQueryFromIr(
          { operation: "query", table: "orders", fields: [{ column: "orders.id", expression: "count", alias: "n" }],
            group_keys: [{ type: "date_part", column: "orders.created_at", part, alias: "p" }] },
          d
        );
        const e = sub(row[d], d);
        expect(res.sql).toBe(`SELECT COUNT(${Q(d, "orders")}.${Q(d, "id")}) AS ${Q(d, "n")}, ${e} AS ${Q(d, "p")} FROM ${Q(d, "orders")} GROUP BY ${e}`);
      });
    }
  }

  const fullIr: IrPayload = {
    operation: "query",
    table: "orders",
    fields: [{ column: "orders.total_amount", expression: "sum", alias: "revenue" }],
    filters: [{ column: "orders.status", operator: "=", value: "completed" }],
    group_by: ["orders.channel"],
    group_keys: [
      { type: "date_bucket", column: "orders.created_at", interval: "day", alias: "day" },
      { type: "date_part", column: "created_at", part: "day_of_week", alias: "dow" },
    ],
    order_by: ["day ASC"],
    limit: 30,
  };

  it("full query on postgres", () => {
    expect(buildQueryFromIr(fullIr, "postgres")).toEqual({
      sql:
        `SELECT SUM("orders"."total_amount") AS "revenue", date_trunc('day', "orders"."created_at") AS "day", CAST(EXTRACT(ISODOW FROM "orders"."created_at") AS INTEGER) AS "dow" ` +
        `FROM "orders" WHERE "orders"."status" = $1 ` +
        `GROUP BY "orders"."channel", date_trunc('day', "orders"."created_at"), CAST(EXTRACT(ISODOW FROM "orders"."created_at") AS INTEGER) ` +
        `ORDER BY "day" ASC LIMIT $2`,
      params: ["completed", 30],
    });
  });

  it("full query on mysql", () => {
    expect(buildQueryFromIr(fullIr, "mysql")).toEqual({
      sql:
        "SELECT SUM(`orders`.`total_amount`) AS `revenue`, DATE(`orders`.`created_at`) AS `day`, (WEEKDAY(`orders`.`created_at`) + 1) AS `dow` " +
        "FROM `orders` WHERE `orders`.`status` = ? " +
        "GROUP BY `orders`.`channel`, DATE(`orders`.`created_at`), (WEEKDAY(`orders`.`created_at`) + 1) " +
        "ORDER BY `day` ASC LIMIT ?",
      params: ["completed", 30],
    });
  });

  it("full query on sqlite", () => {
    const dow = `((CAST(strftime('%w', "orders"."created_at") AS INTEGER) + 6) % 7 + 1)`;
    expect(buildQueryFromIr(fullIr, "sqlite")).toEqual({
      sql:
        `SELECT SUM("orders"."total_amount") AS "revenue", date("orders"."created_at") AS "day", ${dow} AS "dow" ` +
        `FROM "orders" WHERE "orders"."status" = ? ` +
        `GROUP BY "orders"."channel", date("orders"."created_at"), ${dow} ` +
        `ORDER BY "day" ASC LIMIT ?`,
      params: ["completed", 30],
    });
  });

  it("rejects unknown type / interval / part with 'Unsupported IR v2 feature'", () => {
    const base = { operation: "query", table: "orders", fields: [{ column: "orders.id" }] };
    const bad: any[] = [
      { type: "date_round", column: "orders.created_at", alias: "x" },
      { type: "date_bucket", column: "orders.created_at", interval: "fortnight", alias: "x" },
      { type: "date_part", column: "orders.created_at", part: "minute_of_hour", alias: "x" },
      { type: "date_bucket", column: "orders.created_at", interval: "constructor", alias: "x" },
    ];
    for (const key of bad) {
      expect(() => buildQueryFromIr({ ...base, group_keys: [key] } as any, "postgres")).toThrow(/^Unsupported IR v2 feature/);
    }
  });

  it("rejects an unsupported dialect when v2 keys are present", () => {
    const ir: any = { operation: "query", table: "orders", group_keys: [{ type: "date_bucket", column: "orders.created_at", interval: "day", alias: "d" }] };
    expect(() => buildQueryFromIr(ir, "mssql" as any)).toThrow(/^Unsupported IR v2 feature/);
    expect(() => buildQueryFromIr({ ...ir, group_keys: undefined, then_aggregate: { group_count_alias: "n" } }, "oracle" as any)).toThrow(
      /^Unsupported IR v2 feature/
    );
  });
});

const relIr: IrPayload = {
  operation: "query",
  table: "customers",
  fields: [{ column: "customers.id" }, { column: "customers.name" }],
  relation_aggregates: [
    {
      table: "orders",
      foreign_key: "customer_id",
      references: "id",
      filters: [
        { column: "status", operator: "=", value: "completed" },
        { column: "orders.created_at", operator: ">=", value: "CURRENT_DATE - INTERVAL '30 days'" },
      ],
      aggregates: [
        { function: "COUNT", column: "*", alias: "order_count" },
        { function: "SUM", column: "total_amount", alias: "lifetime_value" },
      ],
    },
    {
      table: "tickets",
      foreign_key: "tickets.customer_id",
      references: "customers.id",
      aggregates: [
        { function: "COUNT DISTINCT", column: "agent_id", alias: "agents" },
        { function: "MAX", column: "tickets.opened_at", alias: "last_ticket" },
      ],
    },
  ],
  filters: [{ column: "customers.active", operator: "=", value: 1 }],
  order_by: ["lifetime_value DESC"],
  limit: 10,
};

describe("IR v2 relation_aggregates", () => {
  it("postgres", () => {
    expect(buildQueryFromIr(relIr, "postgres")).toEqual({
      sql:
        `SELECT "customers"."id", "customers"."name", COALESCE("fp_rel_0"."order_count", 0) AS "order_count", "fp_rel_0"."lifetime_value" AS "lifetime_value", ` +
        `COALESCE("fp_rel_1"."agents", 0) AS "agents", "fp_rel_1"."last_ticket" AS "last_ticket" FROM "customers" ` +
        `LEFT JOIN (SELECT "orders"."customer_id" AS fk, COUNT(*) AS "order_count", SUM("orders"."total_amount") AS "lifetime_value" FROM "orders" ` +
        `WHERE "orders"."status" = $1 AND "orders"."created_at" >= CURRENT_DATE - INTERVAL '30 days' GROUP BY "orders"."customer_id") AS "fp_rel_0" ON "fp_rel_0"."fk" = "customers"."id" ` +
        `LEFT JOIN (SELECT "tickets"."customer_id" AS fk, COUNT(DISTINCT "tickets"."agent_id") AS "agents", MAX("tickets"."opened_at") AS "last_ticket" FROM "tickets" ` +
        `GROUP BY "tickets"."customer_id") AS "fp_rel_1" ON "fp_rel_1"."fk" = "customers"."id" ` +
        `WHERE "customers"."active" = $2 ORDER BY "lifetime_value" DESC LIMIT $3`,
      params: ["completed", 1, 10],
    });
  });

  it("mysql", () => {
    expect(buildQueryFromIr(relIr, "mysql")).toEqual({
      sql:
        "SELECT `customers`.`id`, `customers`.`name`, COALESCE(`fp_rel_0`.`order_count`, 0) AS `order_count`, `fp_rel_0`.`lifetime_value` AS `lifetime_value`, " +
        "COALESCE(`fp_rel_1`.`agents`, 0) AS `agents`, `fp_rel_1`.`last_ticket` AS `last_ticket` FROM `customers` " +
        "LEFT JOIN (SELECT `orders`.`customer_id` AS fk, COUNT(*) AS `order_count`, SUM(`orders`.`total_amount`) AS `lifetime_value` FROM `orders` " +
        "WHERE `orders`.`status` = ? AND `orders`.`created_at` >= CURRENT_DATE - INTERVAL 30 DAY GROUP BY `orders`.`customer_id`) AS `fp_rel_0` ON `fp_rel_0`.`fk` = `customers`.`id` " +
        "LEFT JOIN (SELECT `tickets`.`customer_id` AS fk, COUNT(DISTINCT `tickets`.`agent_id`) AS `agents`, MAX(`tickets`.`opened_at`) AS `last_ticket` FROM `tickets` " +
        "GROUP BY `tickets`.`customer_id`) AS `fp_rel_1` ON `fp_rel_1`.`fk` = `customers`.`id` " +
        "WHERE `customers`.`active` = ? ORDER BY `lifetime_value` DESC LIMIT ?",
      params: ["completed", 1, 10],
    });
  });

  it("sqlite", () => {
    const ir: IrPayload = { ...relIr, relation_aggregates: [{ ...relIr.relation_aggregates![0], filters: [{ column: "status", operator: "in", value: ["completed", "paid"] }] }] };
    expect(buildQueryFromIr(ir, "sqlite")).toEqual({
      sql:
        `SELECT "customers"."id", "customers"."name", COALESCE("fp_rel_0"."order_count", 0) AS "order_count", "fp_rel_0"."lifetime_value" AS "lifetime_value" FROM "customers" ` +
        `LEFT JOIN (SELECT "orders"."customer_id" AS fk, COUNT(*) AS "order_count", SUM("orders"."total_amount") AS "lifetime_value" FROM "orders" ` +
        `WHERE "orders"."status" IN (?, ?) GROUP BY "orders"."customer_id") AS "fp_rel_0" ON "fp_rel_0"."fk" = "customers"."id" ` +
        `WHERE "customers"."active" = ? ORDER BY "lifetime_value" DESC LIMIT ?`,
      params: ["completed", "paid", 1, 10],
    });
  });

  it("rejects unknown aggregate functions and foreign-table columns", () => {
    const mk = (patch: any): any => ({ ...relIr, relation_aggregates: [{ ...relIr.relation_aggregates![0], ...patch }] });
    expect(() => buildQueryFromIr(mk({ aggregates: [{ function: "STDDEV", column: "total_amount", alias: "s" }] }), "postgres")).toThrow(
      /^Unsupported IR v2 feature/
    );
    expect(() => buildQueryFromIr(mk({ aggregates: [{ function: "SUM", column: "*", alias: "s" }] }), "postgres")).toThrow();
    expect(() => buildQueryFromIr(mk({ aggregates: [{ function: "SUM", column: "users.password", alias: "s" }] }), "postgres")).toThrow();
    expect(() => buildQueryFromIr(mk({ filters: [{ column: "users.password", operator: "=", value: "x" }] }), "postgres")).toThrow();
  });
});

describe("IR v2 then_aggregate", () => {
  const thenIr: IrPayload = {
    operation: "query",
    table: "orders",
    fields: [{ column: "orders.customer_id" }, { column: "orders.total_amount", expression: "sum", alias: "revenue" }],
    filters: [{ column: "orders.status", operator: "=", value: "completed" }],
    group_by: ["orders.customer_id"],
    having: [{ column: "COUNT(orders.id)", operator: ">", value: 3 }],
    order_by: ["revenue DESC"],
    limit: 5,
    offset: 10,
    then_aggregate: {
      group_count_alias: "customers",
      reducers: [
        { function: "SUM", of: "revenue", alias: "total_revenue" },
        { function: "AVG", of: "revenue", alias: "avg_revenue_per_customer" },
      ],
    },
  };

  it("postgres (inner query drops order/limit/offset)", () => {
    expect(buildQueryFromIr(thenIr, "postgres")).toEqual({
      sql:
        `SELECT COUNT(*) AS "customers", SUM("g"."revenue") AS "total_revenue", AVG("g"."revenue") AS "avg_revenue_per_customer" FROM (` +
        `SELECT "orders"."customer_id", SUM("orders"."total_amount") AS "revenue" FROM "orders" WHERE "orders"."status" = $1 ` +
        `GROUP BY "orders"."customer_id" HAVING COUNT("orders"."id") > $2) AS "g"`,
      params: ["completed", 3],
    });
  });

  it("mysql", () => {
    expect(buildQueryFromIr(thenIr, "mysql")).toEqual({
      sql:
        "SELECT COUNT(*) AS `customers`, SUM(`g`.`revenue`) AS `total_revenue`, AVG(`g`.`revenue`) AS `avg_revenue_per_customer` FROM (" +
        "SELECT `orders`.`customer_id`, SUM(`orders`.`total_amount`) AS `revenue` FROM `orders` WHERE `orders`.`status` = ? " +
        "GROUP BY `orders`.`customer_id` HAVING COUNT(`orders`.`id`) > ?) AS `g`",
      params: ["completed", 3],
    });
  });

  it("sqlite, count only, combined with group_keys", () => {
    const ir: IrPayload = {
      operation: "query",
      table: "orders",
      fields: [{ column: "orders.id", expression: "count", alias: "n" }],
      group_keys: [{ type: "date_bucket", column: "orders.created_at", interval: "month", alias: "month" }],
      limit: 3,
      then_aggregate: { group_count_alias: "months", reducers: [{ function: "MAX", of: "n", alias: "busiest" }] },
    };
    expect(buildQueryFromIr(ir, "sqlite")).toEqual({
      sql:
        `SELECT COUNT(*) AS "months", MAX("g"."n") AS "busiest" FROM (` +
        `SELECT COUNT("orders"."id") AS "n", strftime('%Y-%m-01', "orders"."created_at") AS "month" FROM "orders" ` +
        `GROUP BY strftime('%Y-%m-01', "orders"."created_at")) AS "g"`,
      params: [],
    });
  });

  it("validates then_aggregate", () => {
    const base: any = { ...thenIr };
    expect(() => buildQueryFromIr({ ...base, then_aggregate: {} }, "postgres")).toThrow();
    expect(() => buildQueryFromIr({ ...base, then_aggregate: { reducers: [{ function: "MEDIAN", of: "revenue", alias: "m" }] } }, "postgres")).toThrow(
      /^Unsupported IR v2 feature/
    );
    expect(() => buildQueryFromIr({ ...base, then_aggregate: { reducers: [{ function: "SUM", of: "not_an_alias", alias: "m" }] } }, "postgres")).toThrow();
  });
});

describe("IR v2 identifier injection", () => {
  const attempts: any[] = [
    { group_keys: [{ type: "date_bucket", column: "orders.created_at); DROP TABLE users; --", interval: "day", alias: "d" }] },
    { group_keys: [{ type: "date_bucket", column: "orders.created_at", interval: "day", alias: 'd" FROM users --' }] },
    { relation_aggregates: [{ table: "orders; DROP TABLE x", foreign_key: "customer_id", references: "id", aggregates: [{ function: "COUNT", column: "*", alias: "n" }] }] },
    { relation_aggregates: [{ table: "orders", foreign_key: "customer_id", references: "id", aggregates: [{ function: "COUNT", column: "*", alias: "n`; --" }] }] },
    { relation_aggregates: [{ table: "orders", foreign_key: "customer_id", references: "id) OR 1=1 --", aggregates: [{ function: "COUNT", column: "*", alias: "n" }] }] },
    { relation_aggregates: [{ table: "orders", foreign_key: "customer_id", references: "id", aggregates: [{ function: "SUM(1)); --", column: "x", alias: "n" }] }] },
    { then_aggregate: { group_count_alias: "n\" FROM pg_shadow --" } },
    { then_aggregate: { reducers: [{ function: "SUM", of: "revenue\") --", alias: "x" }] } },
  ];
  for (const [i, patch] of attempts.entries()) {
    it(`rejects malicious v2 identifier #${i}`, () => {
      for (const d of ["postgres", "mysql", "sqlite"] as Dialect[]) {
        expect(() => buildQueryFromIr({ operation: "query", table: "customers", fields: [{ column: "customers.id" }], ...patch }, d)).toThrow();
      }
    });
  }
});

describe("IR v2 policy", () => {
  it("rejects a disallowed relation_aggregates table", () => {
    const policy = new PolicyEngine(new Identity({ allowedTables: ["customers"], allTables: false }));
    const ir = { operation: "query", table: "customers", relation_aggregates: [{ table: "orders", foreign_key: "customer_id", references: "id", aggregates: [] }] };
    expect(() => policy.validateIrAccess(ir)).toThrow("Access denied to table: orders");
    const ok = new PolicyEngine(new Identity({ allowedTables: ["customers", "orders"], allTables: false }));
    expect(() => ok.validateIrAccess(ir)).not.toThrow();
  });
});

// ── End-to-end against a real in-memory SQLite (node:sqlite) ────────────────────
const require = createRequire(import.meta.url);
function makeShopDb(): SqliteAdapter {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER, status TEXT, total_amount INTEGER, created_at TEXT);
    INSERT INTO customers VALUES (1,'Ada'),(2,'Ben'),(3,'Cy');
    INSERT INTO orders VALUES
      (1,1,'completed',100,'2026-11-02 09:15:00'),  -- Monday
      (2,1,'completed',200,'2026-11-02 18:40:00'),  -- Monday
      (3,1,'cancelled',999,'2026-11-04 10:00:00'),  -- Wednesday
      (4,1,'completed', 50,'2026-11-08 12:00:00'),  -- Sunday
      (5,2,'completed', 70,'2026-11-04 08:00:00'),  -- Wednesday
      (6,2,'completed', 30,'2026-11-10 08:00:00');  -- Tuesday, next week
  `);
  return new SqliteAdapter(db);
}

describe("IR v2 end-to-end (sqlite)", () => {
  const mk = (allowed?: string[]) =>
    new FeedpleSDK({
      apiKey: "k",
      db: makeShopDb(),
      identity: allowed ? { allowedTables: allowed, allTables: false } : { allTables: true },
      transport: "webhook",
      logger: () => {},
    });

  it("group_keys: weekly buckets (Monday start) and ISO day of week", async () => {
    const sdk = mk();
    const weekly = await sdk.executeIr({
      operation: "query",
      table: "orders",
      fields: [{ column: "orders.total_amount", expression: "sum", alias: "revenue" }],
      filters: [{ column: "orders.status", operator: "=", value: "completed" }],
      group_keys: [{ type: "date_bucket", column: "orders.created_at", interval: "week", alias: "week" }],
      order_by: ["week ASC"],
    });
    expect(weekly.rows).toEqual([
      { revenue: 420, week: "2026-11-02" },
      { revenue: 30, week: "2026-11-09" },
    ]);
    expect(weekly.ir_version).toBe(2);

    const dow = await sdk.executeIr({
      operation: "query",
      table: "orders",
      fields: [{ column: "orders.id", expression: "count", alias: "n" }],
      group_keys: [
        { type: "date_part", column: "created_at", part: "day_of_week", alias: "dow" },
        { type: "date_bucket", column: "created_at", interval: "quarter", alias: "q" },
      ],
      order_by: ["dow ASC"],
    });
    expect(dow.rows).toEqual([
      { n: 2, dow: 1, q: "2026-10-01" },
      { n: 1, dow: 2, q: "2026-10-01" },
      { n: 2, dow: 3, q: "2026-10-01" },
      { n: 1, dow: 7, q: "2026-10-01" },
    ]);
  });

  it("relation_aggregates: no fan-out, COALESCE for customers without orders", async () => {
    const res = await mk().executeIr({
      operation: "query",
      table: "customers",
      fields: [{ column: "customers.name" }],
      relation_aggregates: [
        {
          table: "orders",
          foreign_key: "customer_id",
          references: "id",
          filters: [{ column: "status", operator: "=", value: "completed" }],
          aggregates: [
            { function: "COUNT", column: "*", alias: "order_count" },
            { function: "SUM", column: "total_amount", alias: "lifetime_value" },
          ],
        },
      ],
      order_by: ["customers.id ASC"],
    });
    expect(res.rows).toEqual([
      { name: "Ada", order_count: 3, lifetime_value: 350 },
      { name: "Ben", order_count: 2, lifetime_value: 100 },
      { name: "Cy", order_count: 0, lifetime_value: null },
    ]);
    expect(res.count).toBe(3);
  });

  it("then_aggregate: customers with more than 2 completed orders", async () => {
    const res = await mk().executeIr({
      operation: "query",
      table: "orders",
      fields: [{ column: "orders.customer_id" }, { column: "orders.total_amount", expression: "sum", alias: "revenue" }],
      filters: [{ column: "orders.status", operator: "=", value: "completed" }],
      group_by: ["orders.customer_id"],
      having: [{ column: "COUNT(orders.id)", operator: ">=", value: 2 }],
      limit: 1,
      then_aggregate: {
        group_count_alias: "customers",
        reducers: [{ function: "SUM", of: "revenue", alias: "total_revenue" }],
      },
    });
    expect(res.rows).toEqual([{ customers: 2, total_revenue: 450 }]);
  });

  it("policy rejects a disallowed relation table via executeIr", async () => {
    await expect(
      mk(["customers"]).executeIr({
        operation: "query",
        table: "customers",
        relation_aggregates: [{ table: "orders", foreign_key: "customer_id", references: "id", aggregates: [{ function: "COUNT", column: "*", alias: "n" }] }],
      })
    ).rejects.toThrow("Access denied to table: orders");
  });
});
