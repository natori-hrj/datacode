import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";

export interface QueryResult {
  columns: { name: string; type: string }[];
  rows: Record<string, unknown>[];
  rowCount: number;
  elapsedMs: number;
}

/**
 * DuckDB, used for querying local files.
 *
 * It reads parquet and csv directly with no conversion step, which is what
 * keeps `query_local` as thin as it is. The database itself is in-memory, so
 * the files being read are never modified.
 */
export class DuckDB {
  #instance: DuckDBInstance | undefined;
  #connection: DuckDBConnection | undefined;

  async #connect(): Promise<DuckDBConnection> {
    if (!this.#connection) {
      this.#instance = await DuckDBInstance.create(":memory:");
      this.#connection = await this.#instance.connect();
    }
    return this.#connection;
  }

  async query(sql: string): Promise<QueryResult> {
    const connection = await this.#connect();
    const startedAt = performance.now();
    const reader = await connection.runAndReadAll(sql);
    const elapsedMs = performance.now() - startedAt;

    const names = reader.columnNames();
    const types = reader.columnTypes();
    const rows = reader.getRowObjects();

    return {
      columns: names.map((name, i) => ({
        name,
        type: types[i]?.toString() ?? "UNKNOWN",
      })),
      rows: rows.map(normalizeRow),
      rowCount: rows.length,
      elapsedMs,
    };
  }

  async close(): Promise<void> {
    this.#connection?.closeSync();
    this.#connection = undefined;
    this.#instance = undefined;
  }
}

/**
 * DuckDB hands back BigInts for BIGINT and dedicated objects for dates.
 * JSON.stringify throws on the first of those, so flatten everything.
 */
function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = normalizeValue(value);
  }
  return out;
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    // Anything that would lose precision as a Number stays a string.
    return value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (typeof value === "object") {
    // DuckDB's date, time and decimal types all render correctly via toString.
    return value.toString();
  }
  return value;
}

/** Quote a value for use as a SQL string literal. */
export function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
