import { describe, it, expect } from "vitest";
import { buildQueryFromIr } from "../../src/ir/builder.js";
import { IrPayload } from "../../src/ir/types.js";

describe("buildQueryFromIr", () => {
  it("compiles standard select with filters and join for Postgres", () => {
    const ir: IrPayload = {
      operation: "query",
      table: "orders",
      fields: [
        { column: "orders.id" },
        { column: "users.name", alias: "user_name" },
      ],
      joins: [
        {
          table: "users",
          on_left: "orders.user_id",
          on_right: "users.id",
          join_type: "INNER",
        },
      ],
      filters: [
        { column: "orders.status", operator: "eq", value: "pending" },
        { column: "orders.total", operator: "gte", value: 100 },
      ],
      order_by: ["orders.created_at DESC"],
      limit: 10,
      offset: 0,
    };

    const res = buildQueryFromIr(ir, "postgres");

    expect(res.sql).toBe(
      'SELECT "orders"."id", "users"."name" AS "user_name" FROM "orders" INNER JOIN "users" ON "orders"."user_id" = "users"."id" WHERE "orders"."status" = $1 AND "orders"."total" >= $2 ORDER BY "orders"."created_at" DESC LIMIT $3 OFFSET $4'
    );
    expect(res.params).toEqual(["pending", 100, 10, 0]);
  });

  it("handles raw datetime expressions without parameterization", () => {
    const ir: IrPayload = {
      operation: "query",
      table: "logs",
      filters: [
        { column: "created_at", operator: "gte", value: "NOW()" },
      ],
    };

    const res = buildQueryFromIr(ir, "postgres");
    expect(res.sql).toBe('SELECT "logs".* FROM "logs" WHERE "created_at" >= NOW()');
    expect(res.params).toEqual([]);
  });

  it("compiles IN operator", () => {
    const ir: IrPayload = {
      operation: "query",
      table: "users",
      filters: [
        { column: "role", operator: "in", value: ["admin", "editor"] },
      ],
    };

    const res = buildQueryFromIr(ir, "mysql");
    expect(res.sql).toBe('SELECT "users".* FROM "users" WHERE "role" IN (?, ?)');
    expect(res.params).toEqual(["admin", "editor"]);
  });

  it("compiles multi-source relation UNION ALL stream join", () => {
    const ir: IrPayload = {
      operation: "query",
      table: "users",
      multi_source_relation: [
        { table: "user_actions", entity_key: "user_id", timestamp_column: "created_at" },
        { table: "user_logins", entity_key: "user_id", timestamp_column: "login_at" },
      ],
    };

    const res = buildQueryFromIr(ir, "postgres");
    expect(res.sql).toBe(
      'SELECT "users".* FROM "users" LEFT JOIN (SELECT "user_id" AS entity_ref, "created_at" AS event_at FROM "user_actions" UNION ALL SELECT "user_id" AS entity_ref, "login_at" AS event_at FROM "user_logins") AS event_stream ON event_stream.entity_ref = "users"."id"'
    );
  });
});
