export interface IrField {
  column: string;
  expression?: string | null;
  alias?: string | null;
}

export interface IrJoin {
  table: string;
  on_left: string;
  on_right: string;
  join_type?: string;
}

export interface IrFilter {
  column: string;
  operator: string;
  value?: any;
}

export interface IrFilterGroup {
  logic?: "AND" | "OR" | string;
  filters: IrFilter[];
}

export interface IrMultiSourceRelation {
  table: string;
  entity_key: string;
  timestamp_column: string;
}

export interface IrGroupKey {
  type: "date_bucket" | "date_part" | string;
  column: string;
  interval?: "hour" | "day" | "week" | "month" | "quarter" | "year" | string;
  part?: "hour_of_day" | "day_of_week" | "month_of_year" | "quarter_of_year" | string;
  alias: string;
}

export interface IrRelationAggregateItem {
  function: "COUNT" | "COUNT DISTINCT" | "SUM" | "AVG" | "MIN" | "MAX" | string;
  column: string;
  alias: string;
}

export interface IrRelationAggregate {
  table: string;
  foreign_key: string;
  references: string;
  filters?: IrFilter[];
  aggregates: IrRelationAggregateItem[];
}

export interface IrThenAggregateReducer {
  function: "SUM" | "AVG" | "MIN" | "MAX" | "COUNT" | string;
  of: string;
  alias: string;
}

export interface IrThenAggregate {
  group_count_alias?: string | null;
  reducers?: IrThenAggregateReducer[];
}

export interface IrPayload {
  operation: "query" | string;
  table: string;
  fields?: IrField[];
  joins?: IrJoin[];
  multi_source_relation?: IrMultiSourceRelation[];
  filters?: IrFilter[];
  filter_groups?: IrFilterGroup[];
  group_by?: string | string[];
  having?: IrFilter[];
  order_by?: string | string[];
  limit?: number | null;
  offset?: number | null;
  /** IR v2: date buckets / date parts appended to SELECT and GROUP BY. */
  group_keys?: IrGroupKey[];
  /** IR v2: per-row aggregates over child tables via pre-aggregated LEFT JOINs. */
  relation_aggregates?: IrRelationAggregate[];
  /** IR v2: summarise the groups of the (grouped) inner query into one row. */
  then_aggregate?: IrThenAggregate | null;
}

export interface CompiledQuery {
  sql: string;
  params: any[];
}
