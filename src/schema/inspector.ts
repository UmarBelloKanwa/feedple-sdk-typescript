import { FeedpleDbAdapter, TableDetail } from "../db/adapter.js";
import { Identity } from "../auth/identity.js";
import { filterSensitiveColumns } from "./sensitive.js";

/**
 * Inspects database schema for permitted tables and strips sensitive columns.
 * Mirrors PHP's SchemaServices::getSchema and Python's get_schema.
 */
export async function getSchema(
  db: FeedpleDbAdapter,
  identity: Identity
): Promise<Record<string, TableDetail>> {
  const rawSchema = await db.inspectSchema(identity.allowedTables, identity.allTables);
  return filterSensitiveColumns(rawSchema);
}
