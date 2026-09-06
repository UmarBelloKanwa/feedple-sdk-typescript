export interface IdentityOptions {
  name?: string | null;
  allowedTables?: string[];
  allTables?: boolean;
}

/**
 * Represents the authenticated identity of the tenant's application.
 * Mirrors PHP's Identity and Python's @dataclass Identity.
 */
export class Identity {
  public readonly name: string | null;
  public readonly allowedTables: string[];
  public readonly allTables: boolean;

  constructor(options: IdentityOptions = {}) {
    this.name = options.name ?? null;
    this.allowedTables = options.allowedTables ?? [];
    this.allTables = options.allTables ?? false;
  }
}
