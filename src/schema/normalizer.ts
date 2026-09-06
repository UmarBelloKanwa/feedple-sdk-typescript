import { createHash } from "node:crypto";

/**
 * Recursively sort object keys for deterministic JSON serialization.
 * Mirrors Python's sort_keys=True in json.dumps.
 */
export function sortObjectKeys(obj: any): any {
  if (obj === null || typeof obj !== "object") {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(sortObjectKeys);
  }
  const sortedKeys = Object.keys(obj).sort();
  const sortedObj: Record<string, any> = {};
  for (const key of sortedKeys) {
    sortedObj[key] = sortObjectKeys(obj[key]);
  }
  return sortedObj;
}

/**
 * Produce a deterministic, key-sorted JSON string for hashing.
 * Mirrors Python's _normalize_schema and PHP's SchemaServices::normalizeSchema.
 */
export function normalizeSchema(schema: Record<string, any>): string {
  const sorted = sortObjectKeys(schema);
  return JSON.stringify(sorted);
}

/**
 * Compute SHA-256 hash of normalized schema for change detection.
 * Mirrors Python's _generate_schema_hash and PHP's SchemaServices::generateSchemaHash.
 */
export function generateSchemaHash(schema: Record<string, any>): string {
  const normalizedStr = normalizeSchema(schema);
  return createHash("sha256").update(normalizedStr, "utf-8").digest("hex");
}

/**
 * Pre-check whether two schemas differ in hash.
 */
export function shouldSyncSchema(oldSchema: Record<string, any>, newSchema: Record<string, any>): boolean {
  return generateSchemaHash(oldSchema) !== generateSchemaHash(newSchema);
}
