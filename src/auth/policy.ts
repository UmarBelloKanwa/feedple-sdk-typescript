import { Identity } from "./identity.js";
import { IrExecutionError } from "../errors/errors.js";

/**
 * Row-based access control and table access verification engine.
 * Mirrors PHP's PolicyEngine and Python's PolicyEngine.
 */
export class PolicyEngine {
  constructor(public readonly identity: Identity) {}

  /**
   * Returns true if the identity may access the given table.
   */
  public canAccessTable(table: string): boolean {
    if (this.identity.allTables) {
      return true;
    }
    return this.identity.allowedTables.includes(table);
  }

  /**
   * Validates that every table referenced in the IR is permitted.
   * Throws IrExecutionError if any table is denied.
   */
  public validateIrAccess(ir: Record<string, any>): void {
    if (this.identity.allTables) {
      return;
    }

    const tables: string[] = [];
    if (ir.table && typeof ir.table === "string") {
      tables.push(ir.table);
    }

    if (Array.isArray(ir.joins)) {
      for (const join of ir.joins) {
        if (join && typeof join.table === "string" && join.table !== "") {
          tables.push(join.table);
        }
      }
    }

    // IR v2: relation aggregate tables pass the same allowed-table check as joins.
    if (Array.isArray(ir.relation_aggregates)) {
      for (const rel of ir.relation_aggregates) {
        if (rel && typeof rel.table === "string" && rel.table !== "") {
          tables.push(rel.table);
        }
      }
    }

    for (const table of tables) {
      if (table !== "" && !this.canAccessTable(table)) {
        throw new IrExecutionError(`Access denied to table: ${table}`);
      }
    }
  }
}
