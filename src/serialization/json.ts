/**
 * Custom JSON serialization handling BigInt, Date, and special types.
 * Mirrors Python's SafeJSONEncoder and PHP's JsonSerializer.
 */
export function safeReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "number" && (Number.isNaN(value) || !Number.isFinite(value))) {
    return null;
  }
  return value;
}

/**
 * Serialize an object to JSON safely without throwing on BigInt or Date types.
 */
export function safeStringify(data: unknown, space?: string | number): string {
  return JSON.stringify(data, safeReplacer, space);
}
