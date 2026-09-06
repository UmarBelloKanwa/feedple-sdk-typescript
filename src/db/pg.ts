import { FeedpleDbAdapter, TableDetail, ColumnDetail, ForeignKeyDetail, IndexDetail, UniqueConstraintDetail } from "./adapter.js";

export interface PgQueryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }> | Promise<any[]>;
}

export class PgAdapter implements FeedpleDbAdapter {
  public readonly engineType = "postgres" as const;

  constructor(private readonly db: PgQueryable) {}

  public async query<T = Record<string, any>>(sql: string, params?: any[]): Promise<T[]> {
    const res = await this.db.query(sql, params);
    if (res && Array.isArray(res)) {
      return res as T[];
    }
    if (res && Array.isArray((res as any).rows)) {
      return (res as any).rows as T[];
    }
    return [];
  }

  public async inspectSchema(allowedTables: string[] = [], allTables: boolean = false): Promise<Record<string, TableDetail>> {
    // Fetch list of tables
    const tableRows = await this.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name"
    );
    const existingTables = tableRows.map((r) => r.table_name);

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

    const allowedMap = new Set(tablesToInspect);

    // Columns
    const columnsRows = await this.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = current_schema()
       ORDER BY table_name, ordinal_position`
    );

    const columnsMap: Record<string, ColumnDetail[]> = {};
    for (const row of columnsRows) {
      if (!allowedMap.has(row.table_name)) continue;
      if (!columnsMap[row.table_name]) columnsMap[row.table_name] = [];
      columnsMap[row.table_name].push({
        name: row.column_name,
        type: row.data_type,
        nullable: row.is_nullable.toUpperCase() === "YES",
        default: row.column_default !== null && row.column_default !== undefined ? String(row.column_default) : null,
      });
    }

    // Primary Keys
    const pkRows = await this.query<{ table_name: string; column_name: string }>(
      `SELECT k.table_name, k.column_name
       FROM information_schema.key_column_usage k
       JOIN information_schema.table_constraints c
         ON k.constraint_name = c.constraint_name AND k.table_schema = c.table_schema
       WHERE c.constraint_type = 'PRIMARY KEY'
         AND k.table_schema = current_schema()
       ORDER BY k.table_name, k.ordinal_position`
    );

    const pkMap: Record<string, string[]> = {};
    for (const row of pkRows) {
      if (!allowedMap.has(row.table_name)) continue;
      if (!pkMap[row.table_name]) pkMap[row.table_name] = [];
      pkMap[row.table_name].push(row.column_name);
    }

    // Foreign Keys
    const fkRows = await this.query<{
      table_name: string;
      column_name: string;
      referenced_table_name: string;
      referenced_column_name: string;
      constraint_name: string;
    }>(
      `SELECT k.table_name, k.column_name, ccu.table_name AS referenced_table_name, ccu.column_name AS referenced_column_name, k.constraint_name
       FROM information_schema.key_column_usage k
       JOIN information_schema.table_constraints c
         ON k.constraint_name = c.constraint_name AND k.table_schema = c.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON c.constraint_name = ccu.constraint_name AND c.table_schema = ccu.table_schema
       WHERE c.constraint_type = 'FOREIGN KEY'
         AND k.table_schema = current_schema()
       ORDER BY k.table_name, k.constraint_name, k.ordinal_position`
    );

    const fkRawMap: Record<string, Record<string, ForeignKeyDetail>> = {};
    for (const row of fkRows) {
      if (!allowedMap.has(row.table_name)) continue;
      if (!fkRawMap[row.table_name]) fkRawMap[row.table_name] = {};
      const name = row.constraint_name;
      if (!fkRawMap[row.table_name][name]) {
        fkRawMap[row.table_name][name] = {
          columns: [],
          references_table: row.referenced_table_name,
          references_columns: [],
        };
      }
      fkRawMap[row.table_name][name].columns.push(row.column_name);
      fkRawMap[row.table_name][name].references_columns.push(row.referenced_column_name);
    }

    const fkMap: Record<string, ForeignKeyDetail[]> = {};
    for (const [t, constraints] of Object.entries(fkRawMap)) {
      fkMap[t] = Object.values(constraints);
    }

    // Indexes
    const idxRows = await this.query<{
      table_name: string;
      index_name: string;
      column_name: string;
      is_unique: boolean;
    }>(
      `SELECT t.relname AS table_name, i.relname AS index_name, a.attname AS column_name, ix.indisunique AS is_unique
       FROM pg_class t
       JOIN pg_index ix ON t.oid = ix.indrelid
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
       JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = current_schema()
         AND NOT ix.indisprimary
       ORDER BY t.relname, i.relname`
    );

    const idxRawMap: Record<string, Record<string, IndexDetail>> = {};
    for (const row of idxRows) {
      if (!allowedMap.has(row.table_name)) continue;
      if (!idxRawMap[row.table_name]) idxRawMap[row.table_name] = {};
      const name = row.index_name;
      if (!idxRawMap[row.table_name][name]) {
        idxRawMap[row.table_name][name] = {
          name,
          columns: [],
          unique: Boolean(row.is_unique),
        };
      }
      idxRawMap[row.table_name][name].columns.push(row.column_name);
    }

    const idxMap: Record<string, IndexDetail[]> = {};
    for (const [t, indexes] of Object.entries(idxRawMap)) {
      idxMap[t] = Object.values(indexes);
    }

    // Unique Constraints
    const ucRows = await this.query<{
      table_name: string;
      constraint_name: string;
      column_name: string;
    }>(
      `SELECT k.table_name, k.constraint_name, k.column_name
       FROM information_schema.key_column_usage k
       JOIN information_schema.table_constraints c
         ON k.constraint_name = c.constraint_name AND k.table_schema = c.table_schema
       WHERE c.constraint_type = 'UNIQUE'
         AND k.table_schema = current_schema()
       ORDER BY k.table_name, k.constraint_name, k.ordinal_position`
    );

    const ucRawMap: Record<string, Record<string, string[]>> = {};
    for (const row of ucRows) {
      if (!allowedMap.has(row.table_name)) continue;
      if (!ucRawMap[row.table_name]) ucRawMap[row.table_name] = {};
      const name = row.constraint_name;
      if (!ucRawMap[row.table_name][name]) ucRawMap[row.table_name][name] = [];
      ucRawMap[row.table_name][name].push(row.column_name);
    }

    const ucMap: Record<string, UniqueConstraintDetail[]> = {};
    for (const [t, constraints] of Object.entries(ucRawMap)) {
      ucMap[t] = Object.entries(constraints).map(([name, cols]) => ({ name, columns: cols }));
    }

    const result: Record<string, TableDetail> = {};
    for (const table of tablesToInspect) {
      result[table] = {
        columns: columnsMap[table] ?? [],
        primary_key: pkMap[table] ?? [],
        foreign_keys: fkMap[table] ?? [],
        indexes: idxMap[table] ?? [],
        unique_constraints: ucMap[table] ?? [],
      };
    }

    return result;
  }
}
