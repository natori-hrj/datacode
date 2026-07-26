import fs from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition, ToolOutput } from "@datacode/shared";
import { type DuckDB, type QueryResult, sqlLiteral } from "../duckdb.ts";
import type { Workspace } from "../workspace.ts";

const DATA_EXTENSIONS = new Set([".parquet", ".csv", ".tsv", ".json", ".jsonl"]);
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  ".venv",
  "__pycache__",
]);

/** Rows past this are cut, with the real count reported instead. */
const MAX_RESULT_ROWS = 50;
const MAX_LISTED_FILES = 200;

/**
 * DuckDB statements that write to the filesystem.
 *
 * The database is in-memory, so SELECT is harmless, but COPY ... TO and EXPORT
 * can still write files. Read-only queries are meant to run without asking for
 * approval, so anything that writes gets stopped here instead.
 *
 * This is a guard, not a sandbox. Running write queries properly is what the
 * approval flow is for.
 */
const WRITE_STATEMENT_PATTERN =
  /\b(?:copy\s+.*\bto\b|export\s+database|attach|detach|install|load|pragma\s+enable_external_access)\b/is;

export function createLocalTools(
  workspace: Workspace,
  duckdb: DuckDB,
): ToolDefinition[] {
  return [
    listFilesTool(workspace),
    describeFileTool(workspace, duckdb),
    queryLocalTool(workspace, duckdb),
  ];
}

// ---------------------------------------------------------------------------
// list_files
// ---------------------------------------------------------------------------

function listFilesTool(workspace: Workspace): ToolDefinition {
  return {
    name: "list_files",
    description:
      "List the data files (parquet, csv, tsv, json, jsonl) in the workspace. " +
      "Start here when you do not already know what is available.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        subdirectory: {
          type: "string",
          description:
            "Directory to list, relative to the workspace root. " +
            "Omit to list everything.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input): Promise<ToolOutput> {
      const { subdirectory } = input as { subdirectory?: string };
      const root = await workspace.resolve(subdirectory ?? ".");
      const files = await collectDataFiles(root, MAX_LISTED_FILES);

      if (files.length === 0) {
        return { content: "No data files found." };
      }

      const lines = await Promise.all(
        files.map(async (file) => {
          const stat = await fs.stat(file);
          return `- ${workspace.relative(file)} (${formatBytes(stat.size)})`;
        }),
      );

      const truncated = files.length >= MAX_LISTED_FILES;
      return {
        content:
          lines.join("\n") +
          (truncated ? `\n\n(stopped at ${MAX_LISTED_FILES} files)` : ""),
        meta: { fileCount: files.length, truncated },
      };
    },
  };
}

async function collectDataFiles(root: string, limit: number): Promise<string[]> {
  const found: string[] = [];

  async function walk(directory: string): Promise<void> {
    if (found.length >= limit) return;

    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return; // Unreadable directory — skip it rather than fail the listing.
    }

    for (const entry of entries) {
      if (found.length >= limit) return;
      if (entry.name.startsWith(".")) continue;

      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) await walk(full);
      } else if (DATA_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        found.push(full);
      }
    }
  }

  await walk(root);
  return found.sort();
}

// ---------------------------------------------------------------------------
// describe_file
// ---------------------------------------------------------------------------

function describeFileTool(
  workspace: Workspace,
  duckdb: DuckDB,
): ToolDefinition {
  return {
    name: "describe_file",
    description:
      "Return the schema, row count, per-column statistics and sample rows " +
      "for a parquet or csv file. Read this before writing a query against it.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to the file, relative to the workspace root.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(input): Promise<ToolOutput> {
      const { path: relativePath } = input as { path: string };
      const absolute = await workspace.resolve(relativePath);
      const source = `${sqlLiteral(absolute)}`;

      const [schema, count, sample, summary] = await Promise.all([
        duckdb.query(`DESCRIBE SELECT * FROM ${source}`),
        duckdb.query(`SELECT count(*) AS row_count FROM ${source}`),
        duckdb.query(`SELECT * FROM ${source} LIMIT 5`),
        duckdb.query(`SUMMARIZE SELECT * FROM ${source}`),
      ]);

      const rowCount = count.rows[0]?.["row_count"] ?? 0;

      return {
        content: [
          `# ${relativePath}`,
          `${rowCount} rows`,
          "",
          "## Schema",
          renderTable(schema),
          "",
          "## Column statistics",
          renderTable(summary),
          "",
          "## Sample (5 rows)",
          renderTable(sample),
        ].join("\n"),
        meta: {
          path: relativePath,
          rowCount,
          columns: schema.rows.length,
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// query_local
// ---------------------------------------------------------------------------

function queryLocalTool(workspace: Workspace, duckdb: DuckDB): ToolDefinition {
  return {
    name: "query_local",
    description:
      "Run DuckDB SQL against local files. Reference a file directly in the " +
      "FROM clause, e.g. FROM 'sales.parquet' — the format is inferred from " +
      "the extension. SELECT only; this cannot write files.",
    effect: "read",
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description:
            "The DuckDB SQL to run. Write file paths relative to the " +
            "workspace root.",
        },
      },
      required: ["sql"],
      additionalProperties: false,
    },
    async run(input): Promise<ToolOutput> {
      const { sql } = input as { sql: string };

      if (WRITE_STATEMENT_PATTERN.test(sql)) {
        return {
          content:
            "query_local cannot run statements that write (COPY ... TO, " +
            "EXPORT, ATTACH, INSTALL, LOAD). Return the result as a SELECT.",
          isError: true,
        };
      }

      const resolved = await resolveSqlPaths(sql, workspace);

      let result: QueryResult;
      try {
        result = await duckdb.query(resolved);
      } catch (error) {
        return {
          content: `Query failed: ${(error as Error).message}`,
          isError: true,
        };
      }

      const shown = result.rows.slice(0, MAX_RESULT_ROWS);
      const truncated = result.rowCount > shown.length;

      return {
        content: [
          `${result.rowCount} rows in ${result.elapsedMs.toFixed(0)}ms`,
          "",
          renderTable({ ...result, rows: shown }),
          truncated
            ? `\n(showing the first ${MAX_RESULT_ROWS} of ${result.rowCount} rows)`
            : "",
        ].join("\n"),
        // Shape and timing only — the audit log never holds query results.
        meta: {
          sql: resolved,
          rowCount: result.rowCount,
          columns: result.columns.map((c) => `${c.name}:${c.type}`),
          elapsedMs: Math.round(result.elapsedMs),
        },
      };
    },
  };
}

/**
 * Rewrite string literals that name data files into absolute paths.
 *
 * The model writes relative paths and the workspace check happens here, in one
 * place. A path that fails the check is left alone, so DuckDB reports it as a
 * missing file rather than reading it.
 */
async function resolveSqlPaths(
  sql: string,
  workspace: Workspace,
): Promise<string> {
  const literals = [...sql.matchAll(/'((?:[^']|'')*)'/g)];
  let output = sql;

  for (const match of literals) {
    const raw = match[1];
    if (raw === undefined) continue;

    const value = raw.replaceAll("''", "'");
    if (!DATA_EXTENSIONS.has(path.extname(value).toLowerCase())) continue;
    if (path.isAbsolute(value)) continue;

    try {
      const absolute = await workspace.resolve(value);
      output = output.replace(match[0], sqlLiteral(absolute));
    } catch {
      // Outside the workspace: leave it, let DuckDB fail to find it.
    }
  }

  return output;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderTable(result: Pick<QueryResult, "columns" | "rows">): string {
  if (result.rows.length === 0) return "(0 rows)";

  const headers = result.columns.map((c) => c.name);
  const body = result.rows.map((row) =>
    headers.map((header) => formatCell(row[header])),
  );

  const widths = headers.map((header, i) =>
    Math.max(header.length, ...body.map((row) => (row[i] ?? "").length)),
  );

  const line = (cells: string[]) =>
    "| " + cells.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join(" | ") + " |";

  return [
    line(headers),
    "|" + widths.map((w) => "-".repeat(w + 2)).join("|") + "|",
    ...body.map(line),
  ].join("\n");
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)}${units[unit]}`;
}
