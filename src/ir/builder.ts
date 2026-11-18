import {
  IrPayload,
  CompiledQuery,
  IrField,
  IrJoin,
  IrFilter,
  IrGroupKey,
  IrRelationAggregate,
  IrThenAggregate,
} from "./types.js";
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

// ── IR v2 ────────────────────────────────────────────────────────────────────

const V2_ENGINES = new Set(["postgres", "mysql", "sqlite"]);

function unsupportedV2(detail: string): IrExecutionError {
  return new IrExecutionError(`Unsupported IR v2 feature: ${detail}`);
}

function hasV2Keys(ir: IrPayload): boolean {
  return (
    (ir.group_keys !== undefined && ir.group_keys !== null) ||
    (ir.relation_aggregates !== undefined && ir.relation_aggregates !== null) ||
    (ir.then_aggregate !== undefined && ir.then_aggregate !== null)
  );
}

/** Quoted, table-qualified column; bare names are qualified with `defaultTable`. */
function qualifiedColumn(ref: unknown, defaultTable: string, c: Ctx, requiredTable?: string): string {
  if (typeof ref !== "string" || ref.trim() === "") throw new IrExecutionError(`Invalid column reference: ${String(ref)}`);
  const trimmed = ref.trim();
  let table = defaultTable;
  let col = trimmed;
  const idx = trimmed.indexOf(".");
  if (idx !== -1) {
    table = trimmed.slice(0, idx);
    col = trimmed.slice(idx + 1);
    if (requiredTable !== undefined && table !== requiredTable) {
      throw new IrExecutionError(`Column ${trimmed} must belong to table ${requiredTable}`);
    }
  }
  return `${quoteIdentifier(table, c)}.${quoteIdentifier(col, c)}`;
}

const DATE_BUCKETS: Record<string, Record<EngineType, (col: string) => string>> = {
  hour: {
    postgres: (x) => `date_trunc('hour', ${x})`,
    mysql: (x) => `DATE_FORMAT(${x}, '%Y-%m-%d %H:00:00')`,
    sqlite: (x) => `strftime('%Y-%m-%d %H:00:00', ${x})`,
  },
  day: {
    postgres: (x) => `date_trunc('day', ${x})`,
    mysql: (x) => `DATE(${x})`,
    sqlite: (x) => `date(${x})`,
  },
  week: {
    postgres: (x) => `date_trunc('week', ${x})`,
    mysql: (x) => `DATE_SUB(DATE(${x}), INTERVAL WEEKDAY(${x}) DAY)`,
    sqlite: (x) => `date(${x}, '-' || ((CAST(strftime('%w', ${x}) AS INTEGER) + 6) % 7) || ' days')`,
  },
  month: {
    postgres: (x) => `date_trunc('month', ${x})`,
    mysql: (x) => `DATE_FORMAT(${x}, '%Y-%m-01')`,
    sqlite: (x) => `strftime('%Y-%m-01', ${x})`,
  },
  quarter: {
    postgres: (x) => `date_trunc('quarter', ${x})`,
    mysql: (x) => `MAKEDATE(YEAR(${x}), 1) + INTERVAL (QUARTER(${x}) - 1) QUARTER`,
    sqlite: (x) =>
      `printf('%04d-%02d-01', CAST(strftime('%Y', ${x}) AS INTEGER), ((CAST(strftime('%m', ${x}) AS INTEGER) - 1) / 3) * 3 + 1)`,
  },
  year: {
    postgres: (x) => `date_trunc('year', ${x})`,
    mysql: (x) => `DATE_FORMAT(${x}, '%Y-01-01')`,
    sqlite: (x) => `strftime('%Y-01-01', ${x})`,
  },
};

const DATE_PARTS: Record<string, Record<EngineType, (col: string) => string>> = {
  hour_of_day: {
    postgres: (x) => `CAST(EXTRACT(HOUR FROM ${x}) AS INTEGER)`,
    mysql: (x) => `HOUR(${x})`,
    sqlite: (x) => `CAST(strftime('%H', ${x}) AS INTEGER)`,
  },
  day_of_week: {
    postgres: (x) => `CAST(EXTRACT(ISODOW FROM ${x}) AS INTEGER)`,
    mysql: (x) => `(WEEKDAY(${x}) + 1)`,
    sqlite: (x) => `((CAST(strftime('%w', ${x}) AS INTEGER) + 6) % 7 + 1)`,
  },
  month_of_year: {
    postgres: (x) => `CAST(EXTRACT(MONTH FROM ${x}) AS INTEGER)`,
    mysql: (x) => `MONTH(${x})`,
    sqlite: (x) => `CAST(strftime('%m', ${x}) AS INTEGER)`,
  },
  quarter_of_year: {
    postgres: (x) => `CAST(EXTRACT(QUARTER FROM ${x}) AS INTEGER)`,
    mysql: (x) => `QUARTER(${x})`,
    sqlite: (x) => `((CAST(strftime('%m', ${x}) AS INTEGER) + 2) / 3)`,
  },
};

/** Returns the SQL expression for a group key (without alias). */
function buildGroupKeyExpr(key: IrGroupKey, baseTable: string, c: Ctx): string {
  if (!key || typeof key !== "object") throw unsupportedV2("group_keys entry must be an object");
  const col = qualifiedColumn(key.column, baseTable, c);
  const own = Object.prototype.hasOwnProperty;
  if (key.type === "date_bucket") {
    const interval = String(key.interval ?? "");
    if (!own.call(DATE_BUCKETS, interval)) throw unsupportedV2(`group_keys interval '${interval}'`);
    return DATE_BUCKETS[interval][c.engine](col);
  }
  if (key.type === "date_part") {
    const part = String(key.part ?? "");
    if (!own.call(DATE_PARTS, part)) throw unsupportedV2(`group_keys part '${part}'`);
    return DATE_PARTS[part][c.engine](col);
  }
  throw unsupportedV2(`group_keys type '${String(key.type)}'`);
}

const RELATION_FUNCTIONS = new Set(["COUNT", "COUNT DISTINCT", "SUM", "AVG", "MIN", "MAX"]);

/** Builds the LEFT JOIN for relation i plus its SELECT items. Params belong to the JOIN (in SQL order). */
function buildRelationAggregate(
  rel: IrRelationAggregate,
  i: number,
  baseTable: string,
  c: Ctx
): { joinSql: string; selectItems: string[]; params: any[]; aliases: string[] } {
  if (!rel || typeof rel !== "object") throw unsupportedV2("relation_aggregates entry must be an object");
  if (!rel.table) throw new IrExecutionError("relation_aggregates entry missing 'table'");
  if (!rel.foreign_key) throw new IrExecutionError("relation_aggregates entry missing 'foreign_key'");
  if (!rel.references) throw new IrExecutionError("relation_aggregates entry missing 'references'");
  if (!Array.isArray(rel.aggregates) || rel.aggregates.length === 0) {
    throw new IrExecutionError("relation_aggregates entry requires a non-empty 'aggregates' list");
  }

  const relTable = quoteIdentifier(rel.table, c);
  const fk = qualifiedColumn(rel.foreign_key, rel.table, c, rel.table);
  const relAlias = quoteIdentifier(`fp_rel_${i}`, c);

  const innerSelect: string[] = [`${fk} AS fk`];
  const selectItems: string[] = [];
  const aliases: string[] = [];
  for (const agg of rel.aggregates) {
    if (!agg || typeof agg !== "object") throw unsupportedV2("relation_aggregates aggregate must be an object");
    const fn = String(agg.function ?? "").trim().toUpperCase().replace(/\s+/g, " ");
    if (!RELATION_FUNCTIONS.has(fn)) throw unsupportedV2(`relation_aggregates function '${String(agg.function)}'`);
    const alias = quoteIdentifier(String(agg.alias ?? ""), c);
    let colSql: string;
    if (String(agg.column ?? "").trim() === "*") {
      if (fn !== "COUNT") throw new IrExecutionError(`'*' is only allowed with COUNT in relation_aggregates`);
      colSql = "*";
    } else {
      colSql = qualifiedColumn(agg.column, rel.table, c, rel.table);
    }
    const expr = fn === "COUNT DISTINCT" ? `COUNT(DISTINCT ${colSql})` : `${fn}(${colSql})`;
    innerSelect.push(`${expr} AS ${alias}`);
    const outer = `${relAlias}.${alias}`;
    selectItems.push(fn.startsWith("COUNT") ? `COALESCE(${outer}, 0) AS ${alias}` : `${outer} AS ${alias}`);
    aliases.push(String(agg.alias));
  }

  let sub = `SELECT ${innerSelect.join(", ")} FROM ${relTable}`;
  let params: any[] = [];
  if (Array.isArray(rel.filters) && rel.filters.length > 0) {
    const qualified = rel.filters.map((f) => {
      if (!f || typeof f !== "object") throw new IrExecutionError("Invalid relation filter");
      const col = String(f.column ?? "").trim();
      if (col.includes(".")) {
        if (col.slice(0, col.indexOf(".")) !== rel.table) {
          throw new IrExecutionError(`Relation filter column ${col} must belong to table ${rel.table}`);
        }
        return f;
      }
      return { ...f, column: `${rel.table}.${col}` };
    });
    const [whereSql, whereParams] = buildConditionList(qualified, c);
    if (whereSql !== "") {
      sub += ` WHERE ${whereSql}`;
      params = whereParams;
    }
  }
  sub += ` GROUP BY ${fk}`;

  const ref = qualifiedColumn(rel.references, baseTable, c, baseTable);
  const joinSql = ` LEFT JOIN (${sub}) AS ${relAlias} ON ${relAlias}.${quoteIdentifier("fk", c)} = ${ref}`;
  return { joinSql, selectItems, params, aliases };
}

const THEN_FUNCTIONS = new Set(["SUM", "AVG", "MIN", "MAX", "COUNT"]);

function wrapThenAggregate(inner: string, ta: IrThenAggregate, innerAliases: Set<string> | null, c: Ctx): string {
  if (!ta || typeof ta !== "object" || Array.isArray(ta)) throw unsupportedV2("then_aggregate must be an object");
  const hasCount = ta.group_count_alias !== undefined && ta.group_count_alias !== null && ta.group_count_alias !== "";
  const reducers = ta.reducers ?? [];
  if (!Array.isArray(reducers)) throw unsupportedV2("then_aggregate.reducers must be a list");
  if (!hasCount && reducers.length === 0) {
    throw new IrExecutionError("then_aggregate requires group_count_alias or at least one reducer");
  }
  const g = quoteIdentifier("g", c);
  const items: string[] = [];
  if (hasCount) items.push(`COUNT(*) AS ${quoteIdentifier(String(ta.group_count_alias), c)}`);
  for (const r of reducers) {
    if (!r || typeof r !== "object") throw unsupportedV2("then_aggregate reducer must be an object");
    const fn = String(r.function ?? "").trim().toUpperCase();
    if (!THEN_FUNCTIONS.has(fn)) throw unsupportedV2(`then_aggregate function '${String(r.function)}'`);
    const of = quoteIdentifier(String(r.of ?? ""), c);
    if (innerAliases && !innerAliases.has(String(r.of))) {
      throw new IrExecutionError(`then_aggregate reducer 'of' (${String(r.of)}) is not produced by the inner query`);
    }
    items.push(`${fn}(${g}.${of}) AS ${quoteIdentifier(String(r.alias ?? ""), c)}`);
  }
  return `SELECT ${items.join(", ")} FROM (${inner}) AS ${g}`;
}

/** Output column names of the inner query, or null when unknown (SELECT table.*). */
function innerOutputNames(fields: IrField[] | undefined, v2Aliases: string[]): Set<string> | null {
  if (!fields || fields.length === 0) return null;
  const names = new Set<string>(v2Aliases);
  for (const f of fields) {
    if (f.alias) names.add(String(f.alias));
    else if (f.column && (f.expression === undefined || f.expression === null)) {
      const col = String(f.column).trim();
      names.add(col.includes(".") ? col.slice(col.indexOf(".") + 1) : col);
    }
  }
  return names;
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

  const isV2 = hasV2Keys(ir);
  if (isV2 && !V2_ENGINES.has(engineType)) {
    throw unsupportedV2(`dialect '${String(engineType)}' is not supported`);
  }
  if (ir.group_keys !== undefined && ir.group_keys !== null && !Array.isArray(ir.group_keys)) {
    throw unsupportedV2("group_keys must be a list");
  }
  if (ir.relation_aggregates !== undefined && ir.relation_aggregates !== null && !Array.isArray(ir.relation_aggregates)) {
    throw unsupportedV2("relation_aggregates must be a list");
  }
  const thenAggregate = ir.then_aggregate ?? null;

  const baseTable = ir.table;
  const c: Ctx = { engine: engineType };
  let params: any[] = [];

  // 1. SELECT clause
  let selectClause = buildSelectClause(ir.fields, baseTable, ir.joins || [], c);

  // 1b. IR v2: group keys (after fields) and relation aggregates (appended)
  const groupKeyExprs: string[] = [];
  const v2Aliases: string[] = [];
  const v2Select: string[] = [];
  for (const key of ir.group_keys ?? []) {
    const expr = buildGroupKeyExpr(key, baseTable, c);
    groupKeyExprs.push(expr);
    v2Select.push(`${expr} AS ${quoteIdentifier(String(key.alias ?? ""), c)}`);
    v2Aliases.push(String(key.alias));
  }
  const relationJoins: string[] = [];
  const relationParams: any[] = [];
  (ir.relation_aggregates ?? []).forEach((rel, i) => {
    const built = buildRelationAggregate(rel, i, baseTable, c);
    relationJoins.push(built.joinSql);
    relationParams.push(...built.params);
    v2Select.push(...built.selectItems);
    v2Aliases.push(...built.aliases);
  });
  if (v2Select.length > 0) selectClause += `, ${v2Select.join(", ")}`;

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

  // 3c. IR v2: relation aggregates (pre-aggregated LEFT JOIN subqueries; no fan-out)
  for (const j of relationJoins) sql += j;
  params = params.concat(relationParams);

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
  {
    const groupByArr = ir.group_by ? (Array.isArray(ir.group_by) ? ir.group_by : [ir.group_by]) : [];
    const cols = groupByArr.map((g) => String(g).trim()).filter((g) => g !== "").map((g) => resolveColumnRef(g, c));
    cols.push(...groupKeyExprs);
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

  // 7. ORDER BY clause (IR v2 then_aggregate: the inner query has no ORDER BY / LIMIT / OFFSET)
  if (thenAggregate === null && ir.order_by) {
    const orderByArr = Array.isArray(ir.order_by) ? ir.order_by : [ir.order_by];
    const orderStr = orderByArr.map((o) => String(o).trim()).filter((o) => o !== "").map((o) => resolveOrderByRef(o, c));
    if (orderStr.length > 0) sql += ` ORDER BY ${orderStr.join(", ")}`;
  }

  // 8. LIMIT / 9. OFFSET (empty strings are treated as "not set", like PHP)
  const hasLimit = thenAggregate === null && ir.limit !== undefined && ir.limit !== null && (ir.limit as any) !== "";
  const hasOffset = thenAggregate === null && ir.offset !== undefined && ir.offset !== null && (ir.offset as any) !== "";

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

  // 10. IR v2: then_aggregate wraps the inner query and returns one summary row
  if (thenAggregate !== null) {
    sql = wrapThenAggregate(sql, thenAggregate, innerOutputNames(ir.fields, v2Aliases), c);
  }

  // Dialect parameter formatting (PostgreSQL uses $1, $2... instead of ?)
  if (engineType === "postgres") {
    let paramIndex = 1;
    sql = sql.replace(/\?/g, () => `$${paramIndex++}`);
  }

  return { sql, params };
}
