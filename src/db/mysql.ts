import { FeedpleDbAdapter, TableDetail, ColumnDetail, ForeignKeyDetail, IndexDetail } from "./adapter.js";

export interface MysqlQueryable {
  query(sql: string, params?: any[]): Promise<[any[], any]> | Promise<any[]>;
  execute?(sql: string, params?: any[]): Promise<[any[], any]> | Promise<any[]>;
}

export class MysqlAdapter implements FeedpleDbAdapter {
  public readonly engineType = "mysql" as const;

  constructor(private readonly db: MysqlQueryable) {}

  public async query<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]> {
    const fn = this.db.execute ? this.db.execute.bind(this.db) : this.db.query.bind(this.db);
    const res = await fn(sql, params);
    if (Array.isArray(res)) {
      if (Array.isArray(res[0])) {
        return res[0] as T[];
      }
      return res as T[];
    }
    return [];
  }

  public async inspectSchema(allowedTables: string[] = [], allTables: boolean = false): Promise<Record<string, TableDetail>> {
    const tableRows = await this.query<{ TABLE_NAME: string }>(
      "SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME"
    );
    const existingTables = tableRows.map((r) => r.TABLE_NAME);

    let tablesToInspect: string[] = [];
    if (allTables) {
      tablesToInspect = existingTables;
    } else {
      for (const requested of allowedTables) {
        if (!existingTables.includes(requested)) {
          throw new Error(`Table '${requested}' does not exist in the database`);
        }
      }
      tablesToInspect = allowedTables;
    }

    const result: Record<string, TableDetail> = {};

    for (const table of tablesToInspect) {
      const colRows = await this.query<{
        COLUMN_NAME: string;
        COLUMN_TYPE: string;
        IS_NULLABLE: string;
        COLUMN_DEFAULT: string | null;
      }>(
        "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.columns WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
        [table]
      );

      const columns: ColumnDetail[] = colRows.map((col) => ({
        name: col.COLUMN_NAME,
        type: col.COLUMN_TYPE,
        nullable: col.IS_NULLABLE.toUpperCase() === "YES",
        default: col.COLUMN_DEFAULT !== null && col.COLUMN_DEFAULT !== undefined ? String(col.COLUMN_DEFAULT) : null,
      }));

      const pkRows = await this.query<{ COLUMN_NAME: string }>(
        "SELECT COLUMN_NAME FROM information_schema.key_column_usage WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION",
        [table]
      );
      const primary_key = pkRows.map((r) => r.COLUMN_NAME);

      const fkRows = await this.query<{
        CONSTRAINT_NAME: string;
        COLUMN_NAME: string;
        REFERENCED_TABLE_NAME: string;
        REFERENCED_COLUMN_NAME: string;
      }>(
        "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.key_column_usage WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION",
        [table]
      );

      const fkMap: Record<string, ForeignKeyDetail> = {};
      for (const fk of fkRows) {
        if (!fkMap[fk.CONSTRAINT_NAME]) {
          fkMap[fk.CONSTRAINT_NAME] = {
            columns: [],
            references_table: fk.REFERENCED_TABLE_NAME,
            references_columns: [],
          };
        }
        fkMap[fk.CONSTRAINT_NAME].columns.push(fk.COLUMN_NAME);
        fkMap[fk.CONSTRAINT_NAME].references_columns.push(fk.REFERENCED_COLUMN_NAME);
      }

      const idxRows = await this.query<{
        INDEX_NAME: string;
        COLUMN_NAME: string;
        NON_UNIQUE: number;
      }>(
        "SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE FROM information_schema.statistics WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME != 'PRIMARY' ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        [table]
      );

      const idxMap: Record<string, IndexDetail> = {};
      for (const idx of idxRows) {
        if (!idxMap[idx.INDEX_NAME]) {
          idxMap[idx.INDEX_NAME] = {
            name: idx.INDEX_NAME,
            columns: [],
            unique: Number(idx.NON_UNIQUE) === 0,
          };
        }
        idxMap[idx.INDEX_NAME].columns.push(idx.COLUMN_NAME);
      }

      result[table] = {
        columns,
        primary_key,
        foreign_keys: Object.values(fkMap),
        indexes: Object.values(idxMap),
        unique_constraints: [],
      };
    }

    return result;
  }
}
