import { IrPayload, CompiledQuery, IrField, IrJoin, IrFilter } from "./types.js";
import { EngineType } from "../db/adapter.js";
import { IrExecutionError } from "../errors/errors.js";

const ALLOWED_FUNCTIONS = new Set(["count", "sum", "avg", "min", "max"]);
const RAW_DATETIME_PATTERN = /^(CURRENT_TIMESTAMP|NOW\(\)|CURRENT_DATE)(?:\b|\s|$)/i;

function quoteIdentifier(name: string): string {
  if (!/^[a-zA-Z0-9_$]+$/.test(name)) {
    throw new IrExecutionError(`Invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function resolveColumnRef(ref: string): string {
  const trimmed = ref.trim();
  const match = trimmed.match(/^(MAX|MIN|COUNT|SUM|AVG)\s*\((.+)\)$/i);
  if (match) {
    const fn = match[1].toUpperCase();
    const inner = resolveColumnRef(match[2]);
    return `${fn}(${inner})`;
  }
  if (trimmed.includes(".")) {
    const [tablePart, colPart] = trimmed.split(".", 2);
    return `${quoteIdentifier(tablePart)}.${quoteIdentifier(colPart)}`;
  }
  return quoteIdentifier(trimmed);
}

function resolveOrderByRef(orderString: string): string {
  const parts = orderString.trim().split(/\s+/);
  const colSql = resolveColumnRef(parts[0]);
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

function buildSelectClause(fields: IrField[] | undefined, baseTable: string, joins: IrJoin[] = []): string {
  if (!fields || fields.length === 0) {
    const tables = [baseTable, ...joins.map((j) => j.table)];
    return tables.map((t) => `${quoteIdentifier(t)}.*`).join(", ");
  }

  const parts: string[] = [];
  for (const field of fields) {
    if (!field.column) {
      throw new IrExecutionError("Field missing 'column' key");
    }
    let colSql = resolveColumnRef(field.column);
    if (field.expression !== undefined && field.expression !== null) {
      const exprClean = String(field.expression).toLowerCase();
      colSql = applyAggregation(colSql, field.column, exprClean, String(field.expression));
    }

    if (field.alias) {
      colSql += ` AS ${quoteIdentifier(String(field.alias))}`;
    }

    parts.push(colSql);
  }

  return parts.join(", ");
}

function buildJoinClause(join: IrJoin): string {
  if (!join.table) throw new IrExecutionError("Join missing 'table'");
  if (!join.on_left) throw new IrExecutionError("Join missing 'on_left'");
  if (!join.on_right) throw new IrExecutionError("Join missing 'on_right'");

  const joinType = (join.join_type || "INNER").toUpperCase();
  const isOuter = joinType === "LEFT" || joinType === "LEFT OUTER";
  const keyword = isOuter ? "LEFT JOIN" : "INNER JOIN";

  const leftSql = resolveColumnRef(join.on_left);
  const rightSql = resolveColumnRef(join.on_right);

  return ` ${keyword} ${quoteIdentifier(join.table)} ON ${leftSql} = ${rightSql}`;
}

function buildFilterCondition(filter: IrFilter): [string, any[]] {
  if (!filter.operator) throw new IrExecutionError("Filter missing 'operator'");
  if (!filter.column) throw new IrExecutionError("Filter missing 'column'");

  const operator = filter.operator.toLowerCase();
  const colSql = resolveColumnRef(filter.column);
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
      return [`${colSql} ${comparisonMap[operator]} ${value.trim()}`, []];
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

function buildConditionList(conditions: IrFilter[]): [string, any[]] {
  const parts: string[] = [];
  let params: any[] = [];

  for (const condition of conditions) {
    const [condSql, condParams] = buildFilterCondition(condition);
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
  let params: any[] = [];

  // 1. SELECT clause
  const selectClause = buildSelectClause(ir.fields, baseTable, ir.joins || []);

  // 2. FROM clause
  let sql = `SELECT ${selectClause} FROM ${quoteIdentifier(baseTable)}`;

  // 3. JOIN clauses
  if (ir.joins && Array.isArray(ir.joins)) {
    for (const join of ir.joins) {
      sql += buildJoinClause(join);
    }
  }

  // 3b. Multi-source evidence relation derived JOIN
  if (ir.multi_source_relation && Array.isArray(ir.multi_source_relation) && ir.multi_source_relation.length > 0) {
    const unionParts: string[] = [];
    for (const src of ir.multi_source_relation) {
      const uTbl = quoteIdentifier(src.table);
      const uKey = quoteIdentifier(src.entity_key);
      const uTs = quoteIdentifier(src.timestamp_column);
      unionParts.push(`SELECT ${uKey} AS entity_ref, ${uTs} AS event_at FROM ${uTbl}`);
    }
    const unionSql = unionParts.join(" UNION ALL ");
    const baseTblQuoted = quoteIdentifier(baseTable);
    sql += ` LEFT JOIN (${unionSql}) AS event_stream ON event_stream.entity_ref = ${baseTblQuoted}."id"`;
  }

  // 4. WHERE clause (filters AND filter_groups)
  const whereParts: string[] = [];
  if (ir.filters && ir.filters.length > 0) {
    const [whereSql, whereParams] = buildConditionList(ir.filters);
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
        const [fSql, fParams] = buildFilterCondition(f);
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
    const cols = groupByArr.map(resolveColumnRef);
    sql += ` GROUP BY ${cols.join(", ")}`;
  }

  // 6. HAVING clause
  if (ir.having && ir.having.length > 0) {
    const [havingSql, havingParams] = buildConditionList(ir.having);
    sql += ` HAVING ${havingSql}`;
    params = params.concat(havingParams);
  }

  // 7. ORDER BY clause
  if (ir.order_by) {
    const orderByArr = Array.isArray(ir.order_by) ? ir.order_by : [ir.order_by];
    const orderStr = orderByArr.map(resolveOrderByRef);
    sql += ` ORDER BY ${orderStr.join(", ")}`;
  }

  // 8. LIMIT
  if (ir.limit !== undefined && ir.limit !== null) {
    sql += " LIMIT ?";
    params.push(Number(ir.limit));
  }

  // 9. OFFSET
  if (ir.offset !== undefined && ir.offset !== null) {
    sql += " OFFSET ?";
    params.push(Number(ir.offset));
  }

  // Dialect parameter formatting (PostgreSQL uses $1, $2... instead of ?)
  if (engineType === "postgres") {
    let paramIndex = 1;
    sql = sql.replace(/\?/g, () => `$${paramIndex++}`);
  }

  return { sql, params };
}
