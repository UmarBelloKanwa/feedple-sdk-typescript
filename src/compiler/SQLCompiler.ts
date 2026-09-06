import { PolicyEngine } from "../auth/policy.js";
import { IrExecutionError } from "../errors/errors.js";

/**
 * Validates and checks table permissions for raw SQL statements.
 * Mirrors PHP's SqlCompiler and Python's SQLCompiler.
 */
export class SQLCompiler {
  constructor(
    private readonly policy: PolicyEngine,
    public readonly dialect: "postgres" | "mysql" | "sqlite" = "postgres"
  ) {}

  /**
   * Parse the SQL string and extract table names.
   */
  public parse(sql: string): { sql: string; tables: string[] } {
    return {
      sql,
      tables: this.extractTables(sql),
    };
  }

  /**
   * Extract table names from FROM, JOIN, INTO, UPDATE clauses.
   */
  public extractTables(sql: string): string[] {
    const pattern = /\b(?:FROM|JOIN|INTO|UPDATE)\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_$]*[`"\]]?)/gi;
    const matches: string[] = [];
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(sql)) !== null) {
      if (match[1]) {
        const cleanTable = match[1].replace(/[`"\[\]]/g, "");
        matches.push(cleanTable);
      }
    }

    return Array.from(new Set(matches));
  }

  /**
   * Validate access for extracted table names against PolicyEngine.
   */
  public validateAccess(tables: string[]): void {
    if (this.policy.identity.allTables) {
      return;
    }

    for (const table of tables) {
      if (!this.policy.canAccessTable(table)) {
        throw new IrExecutionError(`Access denied to table: ${table}`);
      }
    }
  }

  /**
   * Parse SQL, validate RBAC access, and return original SQL string.
   */
  public compile(sql: string): string {
    const parsed = this.parse(sql);
    this.validateAccess(parsed.tables);
    return parsed.sql;
  }
}
