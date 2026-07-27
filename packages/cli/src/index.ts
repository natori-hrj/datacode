#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { createSession, loadConfig, defaultConfigPath } from "@datacode/core";
import { startServer, type ServerOptions } from "@datacode/server";
import { renderEvent } from "./render.ts";

const USAGE = `datacode - a coding agent for people who work with data

Usage:
  datacode "<question>"   Answer once and exit
  datacode                Interactive session
  datacode serve          Run the HTTP + SSE server for other frontends

Options:
  -w, --workspace <dir>   Where to look for data files (default: cwd)
  -m, --model <id>        Override the model id (default: claude-opus-5)
  -p, --provider <name>   Provider name from config.toml
  -s, --system <path>     File holding the system prompt
  -c, --config <path>     Config file (default: ${defaultConfigPath()})
      --port <n>          Port for serve (default: 4747)
      --host <addr>       Address for serve (default: 127.0.0.1)
  -h, --help              Show this help
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      workspace: { type: "string", short: "w" },
      model: { type: "string", short: "m" },
      provider: { type: "string", short: "p" },
      system: { type: "string", short: "s" },
      config: { type: "string", short: "c" },
      port: { type: "string" },
      host: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const config = await loadConfig(values.config);

  if (positionals[0] === "serve") {
    return serve({
      config,
      workspaceRoot: values.workspace ?? process.cwd(),
      port: values.port ? Number(values.port) : 4747,
      host: values.host,
    });
  }
  const session = await createSession({
    config,
    workspaceRoot: values.workspace ?? process.cwd(),
    provider: values.provider,
    model: values.model,
    systemPromptFile: values.system,
  });

  try {
    const question = positionals.join(" ").trim();
    if (question) {
      await session.agent.run(question, renderEvent);
      process.stdout.write("\n");
      return 0;
    }
    await repl(session);
    return 0;
  } finally {
    await session.close();
  }
}

async function serve(options: ServerOptions): Promise<number> {
  const server = await startServer(options);

  process.stdout.write(
    `DataCode server listening on ${server.url}\n` +
      `workspace: ${options.workspaceRoot}\n` +
      `Ctrl-C to stop\n`,
  );

  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });

  process.stdout.write("\nShutting down...\n");
  await server.close();
  return 0;
}

async function repl(session: Awaited<ReturnType<typeof createSession>>) {
  process.stdout.write(
    `DataCode (${session.providerId})\n` +
      `workspace: ${session.workspace.root}\n` +
      `Ctrl-D to exit\n\n`,
  );

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const line = (await rl.question("> ")).trim();
      if (!line) continue;
      if (line === "exit" || line === "quit") break;

      try {
        await session.agent.run(line, renderEvent);
      } catch (error) {
        process.stderr.write(`\nerror: ${(error as Error).message}\n`);
      }
      process.stdout.write("\n\n");
    }
  } catch {
    // Ctrl-D rejects the pending question.
  } finally {
    rl.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`error: ${(error as Error).message}\n`);
    process.exit(1);
  },
);
