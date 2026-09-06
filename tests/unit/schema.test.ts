import { describe, it, expect } from "vitest";
import { filterSensitiveColumns } from "../../src/schema/sensitive.js";
import { normalizeSchema, generateSchemaHash } from "../../src/schema/normalizer.js";

describe("Schema Services", () => {
  it("filters sensitive columns case-insensitively", () => {
    const rawSchema = {
      users: {
        columns: [
          { name: "id", type: "integer" },
          { name: "email", type: "varchar" },
          { name: "Password", type: "varchar" },
          { name: "TOKEN", type: "varchar" },
          { name: "secret", type: "varchar" },
        ],
      },
    };

    const filtered = filterSensitiveColumns(rawSchema);
    expect(filtered.users.columns).toEqual([
      { name: "id", type: "integer" },
      { name: "email", type: "varchar" },
    ]);
  });

  it("produces deterministic sorted JSON and SHA-256 hash", () => {
    const schemaA = {
      b: 2,
      a: 1,
      c: { z: 26, y: 25 },
    };

    const schemaB = {
      a: 1,
      c: { y: 25, z: 26 },
      b: 2,
    };

    const normA = normalizeSchema(schemaA);
    const normB = normalizeSchema(schemaB);
    expect(normA).toBe(normB);

    const hashA = generateSchemaHash(schemaA);
    const hashB = generateSchemaHash(schemaB);
    expect(hashA).toBe(hashB);
    expect(hashA.length).toBe(64);
  });
});
