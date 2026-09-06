import { describe, it, expect } from "vitest";
import { normalizeSchema, generateSchemaHash } from "../../src/schema/normalizer.js";
import { filterSensitiveColumns } from "../../src/schema/sensitive.js";
import { buildQueryFromIr } from "../../src/ir/builder.js";
import { SQLCompiler } from "../../src/compiler/SQLCompiler.js";
import { Identity } from "../../src/auth/identity.js";
import { PolicyEngine } from "../../src/auth/policy.js";

describe("Cross-SDK Parity Tests", () => {
  it("matches Python/PHP schema normalization and hashing output", () => {
    const testSchema = {
      users: {
        columns: [
          { default: null, name: "id", nullable: false, type: "INTEGER" },
          { default: null, name: "email", nullable: false, type: "VARCHAR" },
          { default: null, name: "password", nullable: true, type: "VARCHAR" },
        ],
        foreign_keys: [],
        indexes: [],
        primary_key: ["id"],
        unique_constraints: [],
      },
    };

    const sanitized = filterSensitiveColumns(testSchema);
    expect(sanitized.users.columns.find((c) => c.name === "password")).toBeUndefined();

    const normalized = normalizeSchema(sanitized);
    const hash = generateSchemaHash(sanitized);

    // Verify key sorting
    expect(normalized).toBe(
      '{"users":{"columns":[{"default":null,"name":"id","nullable":false,"type":"INTEGER"},{"default":null,"name":"email","nullable":false,"type":"VARCHAR"}],"foreign_keys":[],"indexes":[],"primary_key":["id"],"unique_constraints":[]}}'
    );
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("extracts tables for SQLCompiler parity", () => {
    const identity = new Identity({ allowedTables: ["users", "orders"], allTables: false });
    const policy = new PolicyEngine(identity);
    const compiler = new SQLCompiler(policy, "postgres");

    const sql = "SELECT u.id, o.total FROM users u JOIN orders o ON u.id = o.user_id WHERE u.status = 'active'";
    const extracted = compiler.extractTables(sql);

    expect(extracted).toEqual(["users", "orders"]);
    expect(() => compiler.compile(sql)).not.toThrow();

    const forbiddenSql = "SELECT * FROM admin_passwords WHERE id = 1";
    expect(() => compiler.compile(forbiddenSql)).toThrow("Access denied to table: admin_passwords");
  });
});
