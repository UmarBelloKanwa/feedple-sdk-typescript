import { describe, it, expect } from "vitest";
import { Identity } from "../../src/auth/identity.js";
import { PolicyEngine } from "../../src/auth/policy.js";
import { IrExecutionError } from "../../src/errors/errors.js";

describe("PolicyEngine", () => {
  it("allows all tables when allTables is true", () => {
    const identity = new Identity({ allTables: true });
    const policy = new PolicyEngine(identity);

    expect(policy.canAccessTable("users")).toBe(true);
    expect(policy.canAccessTable("orders")).toBe(true);
    expect(() => policy.validateIrAccess({ table: "secret_table" })).not.toThrow();
  });

  it("restricts access to allowedTables when allTables is false", () => {
    const identity = new Identity({ allowedTables: ["orders", "products"], allTables: false });
    const policy = new PolicyEngine(identity);

    expect(policy.canAccessTable("orders")).toBe(true);
    expect(policy.canAccessTable("products")).toBe(true);
    expect(policy.canAccessTable("users")).toBe(false);

    expect(() => policy.validateIrAccess({ table: "orders" })).not.toThrow();
    expect(() =>
      policy.validateIrAccess({
        table: "orders",
        joins: [{ table: "products" }],
      })
    ).not.toThrow();

    expect(() =>
      policy.validateIrAccess({
        table: "orders",
        joins: [{ table: "users" }],
      })
    ).toThrow(IrExecutionError);
  });
});
