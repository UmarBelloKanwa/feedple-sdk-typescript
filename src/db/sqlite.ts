import { FeedpleDbAdapter, TableDetail, ColumnDetail, ForeignKeyDetail, IndexDetail } from "./adapter.js";

export interface SqliteQueryable {
  prepare?(sql: string): { all(...params: any[]): any[]; get(...params: any[]): any };
  all?(sql: string, ...params: any[]): Promise<any[]> | any[];
  query?(sql: string, params?: any[]): Promise<any[]> | any[];
}

export class SqliteAdapter implements FeedpleDbAdapter {
  public readonly engineType = "sqlite" as const;

  constructor(private readonly db: SqliteQueryable) {}

  public async query<T = Record<string, any>>(sql: string, params: any[] = []): Promise<T[]> {
    if (this.db.prepare) {
      const stmt = this.db.prepare(sql);
      return stmt.all(...params) as T[];
    }
    if (this.db.all) {
      return (await this.db.all(sql, ...params)) as T[];
    }
    if (this.db.query) {
      return (await this.db.query(sql, params)) as T[];
    }
    throw new Error("Sqlite database driver object does not support prepare(), all(), or query() methods");
  }

  public async inspectSchema(allowedTables: string[] = [], allTables: boolean = false): Promise<Record<string, TableDetail>> {
    const tableRows = await this.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    const existingTables = tableRows.map((r) => r.name);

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
      // pragma table_info
      const colRows = await this.query<{
        cid: number;
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>(`PRAGMA table_info("${table}")`);

      const columns: ColumnDetail[] = [];
      const primary_key: string[] = [];

      for (const col of colRows) {
        columns.push({
          name: col.name,
          type: col.type,
          nullable: Number(col.notnull) === 0,
          default: col.dflt_value !== null && col.dflt_value !== undefined ? String(col.dflt_value) : null,
        });
        if (col.pk > 0) {
          primary_key.push(col.name);
        }
      }

      // pragma foreign_key_list
      const fkRows = await this.query<{
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string;
      }>(`PRAGMA foreign_key_list("${table}")`);

      const fkMap: Record<number, ForeignKeyDetail> = {};
      for (const fk of fkRows) {
        if (!fkMap[fk.id]) {
          fkMap[fk.id] = {
            columns: [],
            references_table: fk.table,
            references_columns: [],
          };
        }
        fkMap[fk.id].columns.push(fk.from);
        fkMap[fk.id].references_columns.push(fk.to);
      }

      // pragma index_list
      const idxList = await this.query<{
        name: string;
        unique: number;
        origin: string;
      }>(`PRAGMA index_list("${table}")`);

      const indexes: IndexDetail[] = [];
      for (const idx of idxList) {
        if (idx.origin === "pk") continue;
        const idxCols = await this.query<{ name: string }>(`PRAGMA index_info("${idx.name}")`);
        indexes.push({
          name: idx.name,
          columns: idxCols.map((c) => c.name),
          unique: Number(idx.unique) === 1,
        });
      }

      result[table] = {
        columns,
        primary_key,
        foreign_keys: Object.values(fkMap),
        indexes,
        unique_constraints: [],
      };
    }

    return result;
  }
}
