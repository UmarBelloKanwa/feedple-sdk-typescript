export const SENSITIVE_COLUMNS: ReadonlySet<string> = new Set([
  "password",
  "token",
  "secret",
  "hash",
  "salt",
  "ssn",
  "credit_card",
]);

/**
 * Remove columns matching sensitive names (case-insensitive) from table schemas.
 * Mirrors PHP's SchemaServices::filterSensitiveColumns and Python's filter_sensitive_columns.
 */
export function filterSensitiveColumns<T extends Record<string, any>>(schema: T): T {
  const cloned = JSON.parse(JSON.stringify(schema));
  for (const tableKey of Object.keys(cloned)) {
    const table = cloned[tableKey];
    if (table && Array.isArray(table.columns)) {
      table.columns = table.columns.filter(
        (col: any) => typeof col?.name === "string" && !SENSITIVE_COLUMNS.has(col.name.toLowerCase())
      );
    }
  }
  return cloned as T;
}
