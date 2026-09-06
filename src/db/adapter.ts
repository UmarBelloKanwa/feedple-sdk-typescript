export type EngineType = "postgres" | "mysql" | "sqlite";

export interface ColumnDetail {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
}

export interface ForeignKeyDetail {
  columns: string[];
  references_table: string;
  references_columns: string[];
}

export interface IndexDetail {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface UniqueConstraintDetail {
  name: string;
  columns: string[];
}

export interface TableDetail {
  columns: ColumnDetail[];
  primary_key: string[];
  foreign_keys: ForeignKeyDetail[];
  indexes: IndexDetail[];
  unique_constraints: UniqueConstraintDetail[];
}

export interface FeedpleDbAdapter {
  readonly engineType: EngineType;
  query<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]>;
  inspectSchema(allowedTables?: string[], allTables?: boolean): Promise<Record<string, TableDetail>>;
  close?(): Promise<void>;
}
