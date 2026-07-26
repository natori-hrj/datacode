import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@datacode/shared";
import { DuckDB } from "../duckdb.ts";
import { Workspace } from "../workspace.ts";
import { createLocalTools } from "./local.ts";

let root: string;
let duckdb: DuckDB;
let tools: Record<string, ToolDefinition>;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dc-tool-")));
  duckdb = new DuckDB();

  await fs.writeFile(
    path.join(root, "sales.csv"),
    [
      "order_id,order_date,region,amount,status",
      "1,2026-01-05,east,1200,completed",
      "2,2026-01-17,west,3400,completed",
      "3,2026-02-02,east,890,cancelled",
    ].join("\n"),
  );
  await duckdb.query(
    `COPY (SELECT * FROM '${path.join(root, "sales.csv")}') ` +
      `TO '${path.join(root, "sales.parquet")}' (FORMAT PARQUET)`,
  );

  tools = Object.fromEntries(
    createLocalTools(new Workspace(root), duckdb).map((t) => [t.name, t]),
  );
});

afterAll(async () => {
  await duckdb.close();
  await fs.rm(root, { recursive: true, force: true });
});

describe("list_files", () => {
  it("lists data files and nothing else", async () => {
    await fs.writeFile(path.join(root, "README.md"), "should be skipped");

    const output = await tools["list_files"]!.run({});

    expect(output.content).toContain("sales.csv");
    expect(output.content).toContain("sales.parquet");
    expect(output.content).not.toContain("README.md");
  });
});

describe("describe_file", () => {
  it("returns schema, row count, statistics and samples for parquet", async () => {
    const output = await tools["describe_file"]!.run({ path: "sales.parquet" });

    expect(output.content).toContain("3 rows");
    expect(output.content).toContain("order_date");
    expect(output.content).toContain("DATE");
    expect(output.content).toContain("## Column statistics");
    expect(output.content).toContain("## Sample");
    expect(output.meta).toMatchObject({ rowCount: 3, columns: 5 });
  });

  it("infers csv from the extension too", async () => {
    const output = await tools["describe_file"]!.run({ path: "sales.csv" });
    expect(output.content).toContain("3 rows");
  });

  it("refuses a file outside the workspace", async () => {
    await expect(
      tools["describe_file"]!.run({ path: "../../../etc/hosts" }),
    ).rejects.toThrow(/outside the workspace/);
  });
});

describe("query_local", () => {
  it("resolves relative paths and aggregates", async () => {
    const output = await tools["query_local"]!.run({
      sql:
        "SELECT region, sum(amount) AS total FROM 'sales.parquet' " +
        "WHERE status = 'completed' GROUP BY region ORDER BY total DESC",
    });

    expect(output.isError).toBeFalsy();
    expect(output.content).toContain("west");
    expect(output.content).toContain("3400");
    // The cancelled row is excluded.
    expect(output.content).not.toContain("890");
  });

  it("records shape and timing in meta, never the rows themselves", async () => {
    const output = await tools["query_local"]!.run({
      sql: "SELECT region FROM 'sales.parquet'",
    });

    expect(output.meta).toMatchObject({
      rowCount: 3,
      columns: ["region:VARCHAR"],
    });
    expect(JSON.stringify(output.meta)).not.toContain("east");
  });

  it.each([
    ["COPY ... TO", "COPY (SELECT 1) TO 'leak.csv'"],
    ["EXPORT DATABASE", "EXPORT DATABASE 'dump'"],
    ["ATTACH", "ATTACH 'other.db' AS other"],
    ["INSTALL", "INSTALL httpfs"],
    ["LOAD", "LOAD httpfs"],
  ])("blocks %s", async (_label, sql) => {
    const output = await tools["query_local"]!.run({ sql });

    expect(output.isError).toBe(true);
    expect(output.content).toContain("cannot run statements that write");
  });

  it("writes no file when a statement is blocked", async () => {
    const target = path.join(root, "leak.csv");

    await tools["query_local"]!.run({
      sql: `COPY (SELECT 1 AS a) TO '${target}' (FORMAT CSV)`,
    });

    await expect(fs.access(target)).rejects.toThrow();
  });

  it("reports a SQL error as isError rather than throwing", async () => {
    const output = await tools["query_local"]!.run({
      sql: "SELECT * FROM does_not_exist",
    });

    expect(output.isError).toBe(true);
    expect(output.content).toContain("Query failed");
  });

  it("leaves paths outside the workspace unresolved so DuckDB rejects them", async () => {
    const output = await tools["query_local"]!.run({
      sql: "SELECT * FROM '../../../etc/passwd.csv'",
    });

    expect(output.isError).toBe(true);
  });
});
