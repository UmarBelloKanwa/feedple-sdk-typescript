import { describe, it, expect } from "vitest";
import { PgAdapter } from "../../src/db/pg.js";
import { MysqlAdapter } from "../../src/db/mysql.js";
import { SqliteAdapter } from "../../src/db/sqlite.js";
import { buildQueryFromIr } from "../../src/ir/builder.js";
import { IrPayload } from "../../src/ir/types.js";

describe("Multi-Database Support (PostgreSQL, MySQL, SQLite, Custom)", () => {
  it("supports PostgreSQL engine and parameterization ($1, $2)", async () => {
    const executedQueries: Array<{ sql: string; params?: any[] }> = [];

    const mockPgClient = {
      async query(sql: string, params?: any[]) {
        executedQueries.push({ sql, params });
        if (sql.includes("information_schema.tables")) {
          return { rows: [{ table_name: "users" }] };
        }
        if (sql.includes("information_schema.columns")) {
          return {
            rows: [
              { table_name: "users", column_name: "id", data_type: "integer", is_nullable: "NO", column_default: null },
              { table_name: "users", column_name: "name", data_type: "varchar", is_nullable: "NO", column_default: null },
            ],
          };
        }
        if (sql.includes("information_schema.key_column_usage")) {
          return { rows: [] };
        }
        if (sql.includes("pg_class")) {
          return { rows: [] };
        }
        return { rows: [{ id: 1, name: "Alice" }] };
      },
    };

    const pgAdapter = new PgAdapter(mockPgClient);
    expect(pgAdapter.engineType).toBe("postgres");

    // IR Query for Postgres
    const ir: IrPayload = {
      operation: "query",
      table: "users",
      filters: [{ column: "name", operator: "eq", value: "Alice" }],
    };
    const compiled = buildQueryFromIr(ir, pgAdapter.engineType);
    expect(compiled.sql).toBe('SELECT "users".* FROM "users" WHERE "name" = $1');

    const result = await pgAdapter.query(compiled.sql, compiled.params);
    expect(result).toEqual([{ id: 1, name: "Alice" }]);

    const schema = await pgAdapter.inspectSchema(["users"]);
    expect(schema.users.columns).toEqual([
      { name: "id", type: "integer", nullable: false, default: null },
      { name: "name", type: "varchar", nullable: false, default: null },
    ]);
  });

  it("supports MySQL engine and parameterization (?, ?)", async () => {
    const mockMysqlConn = {
      async execute(sql: string, params?: any[]) {
        if (sql.includes("information_schema.tables")) {
          return [[{ TABLE_NAME: "orders" }], null];
        }
        if (sql.includes("information_schema.columns")) {
          return [[{ COLUMN_NAME: "id", COLUMN_TYPE: "int(11)", IS_NULLABLE: "NO", COLUMN_DEFAULT: null }], null];
        }
        if (sql.includes("information_schema.key_column_usage")) {
          return [[], null];
        }
        if (sql.includes("information_schema.statistics")) {
          return [[], null];
        }
        return [[{ id: 100, total: 250 }], null];
      },
    };

    const mysqlAdapter = new MysqlAdapter(mockMysqlConn);
    expect(mysqlAdapter.engineType).toBe("mysql");

    const ir: IrPayload = {
      operation: "query",
      table: "orders",
      filters: [{ column: "id", operator: "eq", value: 100 }],
    };
    const compiled = buildQueryFromIr(ir, mysqlAdapter.engineType);
    expect(compiled.sql).toBe('SELECT `orders`.* FROM `orders` WHERE `id` = ?');

    const result = await mysqlAdapter.query(compiled.sql, compiled.params);
    expect(result).toEqual([{ id: 100, total: 250 }]);

    const schema = await mysqlAdapter.inspectSchema(["orders"]);
    expect(schema.orders.columns).toEqual([
      { name: "id", type: "int(11)", nullable: false, default: null },
    ]);
  });

  it("supports SQLite engine with PRAGMA schema inspection", async () => {
    const mockSqliteDb = {
      async query(sql: string, params: any[] = []) {
        if (sql.includes("sqlite_master")) {
          return [{ name: "products" }];
        }
        if (sql.includes("PRAGMA table_info")) {
          return [
            { cid: 0, name: "id", type: "INTEGER", notnull: 1, dflt_value: null, pk: 1 },
            { cid: 1, name: "price", type: "REAL", notnull: 0, dflt_value: "0.0", pk: 0 },
          ];
        }
        if (sql.includes("PRAGMA foreign_key_list") || sql.includes("PRAGMA index_list")) {
          return [];
        }
        return [{ id: 10, price: 9.99 }];
      },
    };

    const sqliteAdapter = new SqliteAdapter(mockSqliteDb);
    expect(sqliteAdapter.engineType).toBe("sqlite");

    const ir: IrPayload = {
      operation: "query",
      table: "products",
    };
    const compiled = buildQueryFromIr(ir, sqliteAdapter.engineType);
    expect(compiled.sql).toBe('SELECT "products".* FROM "products"');

    const result = await sqliteAdapter.query(compiled.sql, compiled.params);
    expect(result).toEqual([{ id: 10, price: 9.99 }]);

    const schema = await sqliteAdapter.inspectSchema(["products"]);
    expect(schema.products.columns).toEqual([
      { name: "id", type: "INTEGER", nullable: false, default: null },
      { name: "price", type: "REAL", nullable: true, default: "0.0" },
    ]);
  });
});
