import { IrPayload, CompiledQuery, IrField, IrJoin, IrFilter } from "./types.js";
import { EngineType } from "../db/adapter.js";
import { IrExecutionError } from "../errors/errors.js";

const ALLOWED_FUNCTIONS = new Set(["count", "sum", "avg", "min", "max"]);
// The WHOLE value must be a known-safe datetime expression (optionally +/- one INTERVAL
// literal). A prefix-only match would let "CURRENT_TIMESTAMP; DROP TABLE x" through as raw
// SQL; anything else is bound as an ordinary parameter. (Hardened vs. the original port.)
const RAW_DATETIME_PATTERN =
  /^(CURRENT_TIMESTAMP|NOW\(\))(\s*[-+]\s*INTERVAL\s*['"]\d+\s*[a-zA-Z]+['"])?$|^CURRENT_DATE(\s*[-+]\s*INTERVAL\s*['"]\d+\s*[a-zA-Z]+['"])?$/i;
const INTERVAL_PATTERN = /INTERVAL\s*['"](\d+)\s*([a-zA-Z]+)['"]/gi;

/** Per-build dialect context (identifier quoting, MySQL quirks). */
interface Ctx {
  engine: EngineType;
}

const isMysql = (c: Ctx): boolean => c.engine === "mysql";

function quoteIdentifier(name: string, c: Ctx): string {
  if (typeof name !== "string" || !/^[a-zA-Z0-9_$]+$/.test(name)) {
    throw new IrExecutionError(`Invalid SQL identifier: ${name}`);
  }
  // Backticks for MySQL/MariaDB (double quotes are string literals under default sql_mode).
  return isMysql(c) ? `\`${name}\`` : `"${name}"`;
}

function resolveColumnRef(ref: string, c: Ctx): string {
  const trimmed = String(ref).trim();
  const match = trimmed.match(/^(MAX|MIN|COUNT|SUM|AVG)\s*\((.+)\)$/i);
  if (match) {
    const fn = match[1].toUpperCase();
    return `${fn}(${resolveColumnRef(match[2], c)})`;
  }
  // Bare wildcard (e.g. COUNT(*)) is safe: no identifier is interpolated.
  if (trimmed === "*") return "*";
  if (trimmed.includes(".")) {
    const idx = trimmed.indexOf(".");
    const tablePart = trimmed.slice(0, idx);
    const colPart = trimmed.slice(idx + 1);
    if (colPart === "*") return `${quoteIdentifier(tablePart, c)}.*`;
    return `${quoteIdentifier(tablePart, c)}.${quoteIdentifier(colPart, c)}`;
  }
  return quoteIdentifier(trimmed, c);
}

function resolveOrderByRef(orderString: string, c: Ctx): string {
  const parts = orderString.trim().split(/\s+/);
  const colSql = resolveColumnRef(parts[0], c);
  const direction = parts[1] && parts[1].toUpperCase() === "DESC" ? "DESC" : "ASC";
  return `${colSql} ${direction}`;
}

function applyAggregation(colSql: string, _colRef: string, exprClean: string, exprRaw: string): string {
  if (exprClean.includes("count")) {
    if (exprClean.includes("distinct")) {
      return `COUNT(DISTINCT ${colSql})`;
    }
    return `COUNT(${colSql})`;
  }

  for (const fn of ALLOWED_FUNCTIONS) {
    if (exprClean === fn) {
      return `${fn.toUpperCase()}(${colSql})`;
    }
  }

  throw new IrExecutionError(`Unsupported field expression aggregation: ${exprRaw}`);
}

function buildSelectClause(fields: IrField[] | undefined, baseTable: string, joins: IrJoin[] = [], c: Ctx): string {
  if (!fields || fields.length === 0) {
    const tables = [baseTable, ...joins.map((j) => j.table)];
    return tables.map((t) => `${quoteIdentifier(t, c)}.*`).join(", ");
  }

  const parts: string[] = [];
  for (const field of fields) {
    if (!field.column) {
      throw new IrExecutionError("Field missing 'column' key");
    }
    let colSql = resolveColumnRef(field.column, c);
    if (field.expression !== undefined && field.expression !== null) {
      const exprClean = String(field.expression).toLowerCase();
      colSql = applyAggregation(colSql, field.column, exprClean, String(field.expression));
    }

    if (field.alias) {
      colSql += ` AS ${quoteIdentifier(String(field.alias), c)}`;
    }

    parts.push(colSql);
  }

  return parts.join(", ");
}

function buildJoinClause(join: IrJoin, c: Ctx): string {
  if (!join.table) throw new IrExecutionError("Join missing 'table'");
  if (!join.on_left) throw new IrExecutionError("Join missing 'on_left'");
  if (!join.on_right) throw new IrExecutionError("Join missing 'on_right'");

  const joinType = (join.join_type || "INNER").toUpperCase();
  const isOuter = joinType === "LEFT" || joinType === "LEFT OUTER";
  const keyword = isOuter ? "LEFT JOIN" : "INNER JOIN";

  const leftSql = resolveColumnRef(join.on_left, c);
  const rightSql = resolveColumnRef(join.on_right, c);

  return ` ${keyword} ${quoteIdentifier(join.table, c)} ON ${leftSql} = ${rightSql}`;
}

function buildFilterCondition(filter: IrFilter, c: Ctx): [string, any[]] {
  if (!filter.operator) throw new IrExecutionError("Filter missing 'operator'");
  if (!filter.column) throw new IrExecutionError("Filter missing 'column'");

  const operator = String(filter.operator).toLowerCase();
  const colSql = resolveColumnRef(filter.column, c);
  const value = filter.value;

  const comparisonMap: Record<string, string> = {
    eq: "=",
    "=": "=",
    neq: "!=",
    "!=": "!=",
    gt: ">",
    ">": ">",
    gte: ">=",
    ">=": ">=",
    lt: "<",
    "<": "<",
    lte: "<=",
    "<=": "<=",
  };

  if (comparisonMap[operator]) {
    if (typeof value === "string" && RAW_DATETIME_PATTERN.test(value.trim())) {
      let dt = value.trim();
      if (isMysql(c)) {
        // MySQL has no quoted-unit INTERVAL: INTERVAL '30 days' -> INTERVAL 30 DAY
        dt = dt.replace(INTERVAL_PATTERN, (_m, n: string, unit: string) => `INTERVAL ${n} ${unit.toUpperCase().replace(/S+$/, "")}`);
      }
      return [`${colSql} ${comparisonMap[operator]} ${dt}`, []];
    }
    return [`${colSql} ${comparisonMap[operator]} ?`, [value]];
  }

  if (operator === "in" || operator === "in_") {
    if (!Array.isArray(value)) {
      throw new IrExecutionError("Value for 'in' operator must be an array");
    }
    if (value.length === 0) {
      return ["1 = 0", []];
    }
    const placeholders = value.map(() => "?").join(", ");
    return [`${colSql} IN (${placeholders})`, [...value]];
  }

  if (operator === "not in" || operator === "not_in" || operator === "not_in_") {
    if (!Array.isArray(value)) {
      throw new IrExecutionError("Value for 'not in' operator must be an array");
    }
    if (value.length === 0) {
      return ["1 = 1", []];
    }
    const placeholders = value.map(() => "?").join(", ");
    return [`${colSql} NOT IN (${placeholders})`, [...value]];
  }

  if (operator === "like") {
    return [`${colSql} LIKE ?`, [value]];
  }

  if (operator === "ilike") {
    // MySQL/SQLite have no ILIKE
    if (isMysql(c) || c.engine === "sqlite") return [`LOWER(${colSql}) LIKE LOWER(?)`, [value]];
    return [`${colSql} ILIKE ?`, [value]];
  }

  if (operator === "is_null" || operator === "is null") {
    return [`${colSql} IS NULL`, []];
  }

  if (operator === "is_not_null" || operator === "is not null") {
    return [`${colSql} IS NOT NULL`, []];
  }

  throw new IrExecutionError(`Unsupported filter operator: ${filter.operator}`);
}

function buildConditionList(conditions: IrFilter[], c: Ctx): [string, any[]] {
  const parts: string[] = [];
  let params: any[] = [];

  for (const condition of conditions) {
    const [condSql, condParams] = buildFilterCondition(condition, c);
    if (condSql.trim() === "") continue;
    parts.push(condSql);
    params = params.concat(condParams);
  }

  return [parts.join(" AND "), params];
}

/**
 * Builds a parameterized SQL query from an IR object for the specified engine type.
 * Mirrors PHP's IrBuilder::buildQueryFromIr and Python's build_query_from_ir.
 */
export function buildQueryFromIr(ir: IrPayload, engineType: EngineType = "postgres"): CompiledQuery {
  if (ir.operation !== "query") {
    throw new IrExecutionError(`Unsupported IR operation: ${ir.operation}`);
  }

  if (!ir.table) {
    throw new IrExecutionError("IR is missing primary 'table'");
  }

  const baseTable = ir.table;
  const c: Ctx = { engine: engineType };
  let params: any[] = [];

  // 1. SELECT clause
  const selectClause = buildSelectClause(ir.fields, baseTable, ir.joins || [], c);

  // 2. FROM clause
  let sql = `SELECT ${selectClause} FROM ${quoteIdentifier(baseTable, c)}`;

  // 3. JOIN clauses
  if (ir.joins && Array.isArray(ir.joins)) {
    for (const join of ir.joins) {
      sql += buildJoinClause(join, c);
    }
  }

  // 3b. Multi-source evidence relation derived JOIN
  if (ir.multi_source_relation && Array.isArray(ir.multi_source_relation) && ir.multi_source_relation.length > 0) {
    const unionParts: string[] = [];
    for (const src of ir.multi_source_relation) {
      const uTbl = quoteIdentifier(src.table, c);
      const uKey = quoteIdentifier(src.entity_key, c);
      const uTs = quoteIdentifier(src.timestamp_column, c);
      unionParts.push(`SELECT ${uKey} AS entity_ref, ${uTs} AS event_at FROM ${uTbl}`);
    }
    const unionSql = unionParts.join(" UNION ALL ");
    const baseTblQuoted = quoteIdentifier(baseTable, c);
    sql += ` LEFT JOIN (${unionSql}) AS event_stream ON event_stream.entity_ref = ${baseTblQuoted}.${quoteIdentifier("id", c)}`;
  }

  // 4. WHERE clause (filters AND filter_groups)
  const whereParts: string[] = [];
  if (ir.filters && ir.filters.length > 0) {
    const [whereSql, whereParams] = buildConditionList(ir.filters, c);
    if (whereSql !== "") {
      whereParts.push(whereSql);
      params = params.concat(whereParams);
    }
  }

  if (ir.filter_groups && Array.isArray(ir.filter_groups)) {
    for (const group of ir.filter_groups) {
      if (!group.filters || group.filters.length === 0) continue;
      const logic = (group.logic || "OR").toUpperCase();
      const glue = logic === "AND" ? " AND " : " OR ";
      const groupParts: string[] = [];
      for (const f of group.filters) {
        const [fSql, fParams] = buildFilterCondition(f, c);
        if (fSql.trim() === "") continue;
        groupParts.push(fSql);
        params = params.concat(fParams);
      }
      if (groupParts.length > 0) {
        whereParts.push(`(${groupParts.join(glue)})`);
      }
    }
  }

  if (whereParts.length > 0) {
    sql += ` WHERE ${whereParts.join(" AND ")}`;
  }

  // 5. GROUP BY clause
  if (ir.group_by) {
    const groupByArr = Array.isArray(ir.group_by) ? ir.group_by : [ir.group_by];
    const cols = groupByArr.map((g) => String(g).trim()).filter((g) => g !== "").map((g) => resolveColumnRef(g, c));
    if (cols.length > 0) sql += ` GROUP BY ${cols.join(", ")}`;
  }

  // 6. HAVING clause
  if (ir.having && ir.having.length > 0) {
    const [havingSql, havingParams] = buildConditionList(ir.having, c);
    if (havingSql.trim() !== "") {
      sql += ` HAVING ${havingSql}`;
      params = params.concat(havingParams);
    }
  }

  // 7. ORDER BY clause
  if (ir.order_by) {
    const orderByArr = Array.isArray(ir.order_by) ? ir.order_by : [ir.order_by];
    const orderStr = orderByArr.map((o) => String(o).trim()).filter((o) => o !== "").map((o) => resolveOrderByRef(o, c));
    if (orderStr.length > 0) sql += ` ORDER BY ${orderStr.join(", ")}`;
  }

  // 8. LIMIT / 9. OFFSET (empty strings are treated as "not set", like PHP)
  const hasLimit = ir.limit !== undefined && ir.limit !== null && (ir.limit as any) !== "";
  const hasOffset = ir.offset !== undefined && ir.offset !== null && (ir.offset as any) !== "";

  const toInt = (v: unknown, name: string): number => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new IrExecutionError(`Invalid ${name}: ${String(v)}`);
    return n;
  };

  if (hasLimit) {
    sql += " LIMIT ?";
    params.push(toInt(ir.limit, "limit"));
  } else if (hasOffset && (isMysql(c) || engineType === "sqlite")) {
    // MySQL forbids OFFSET without LIMIT; SQLite requires LIMIT before OFFSET (-1 = unlimited)
    sql += isMysql(c) ? " LIMIT 18446744073709551615" : " LIMIT -1";
  }
  if (hasOffset) {
    sql += " OFFSET ?";
    params.push(toInt(ir.offset, "offset"));
  }

  // Dialect parameter formatting (PostgreSQL uses $1, $2... instead of ?)
  if (engineType === "postgres") {
    let paramIndex = 1;
    sql = sql.replace(/\?/g, () => `$${paramIndex++}`);
  }

  return { sql, params };
}
