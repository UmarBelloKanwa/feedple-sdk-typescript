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
}

export interface CompiledQuery {
  sql: string;
  params: any[];
}
