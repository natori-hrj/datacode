# DataCode

A coding agent for people who work with data.

Ask a question in plain language and the agent designs the query, runs it, and
shows you both the answer and the SQL that produced it. It works against local
parquet and csv files today, with remote data sources planned behind the same
interface.

> **Status: early.** The agent loop runs and can answer questions about local
> files. There is no session persistence, no approval flow, no server, and no
> GUI yet.

## Getting started

Requires Node.js 22 or newer.

```bash
npm install
npm run build
```

Set credentials — any one of these:

```bash
# API key
export ANTHROPIC_API_KEY=sk-ant-...

# OAuth token, as issued by `claude setup-token`
export ANTHROPIC_AUTH_TOKEN=sk-ant-oat01-...

# Through a proxy that speaks the same API
export ANTHROPIC_BASE_URL=https://proxy.example.com/anthropic
export ANTHROPIC_API_KEY=<key the proxy issued>
```

Then run it from a directory holding parquet or csv files:

```bash
# Answer once and exit
npx datacode "Monthly revenue by region, excluding cancelled orders"

# Interactive session
npx datacode

# Point at data somewhere else
npx datacode -w ~/data "What is in sales.parquet?"
```

## Running as a server

Other frontends talk to the agent over HTTP and SSE rather than embedding it,
so the logic stays in one place.

```bash
npx datacode serve            # 127.0.0.1:4747
npx datacode serve --port 8080 --workspace ~/data
```

| Method | Path | What it does |
|---|---|---|
| `POST` | `/session` | Create a session |
| `GET` | `/session/:id` | Session state |
| `DELETE` | `/session/:id` | Close a session |
| `GET` | `/session/:id/events` | Subscribe over SSE |
| `POST` | `/session/:id/message` | Send a message; returns `202` immediately |
| `POST` | `/session/:id/abort` | Stop the running turn |
| `GET` | `/sessions` | List sessions |
| `GET` | `/tools` | List available tools |
| `GET` | `/health` | Liveness |

`POST /message` answers as soon as the turn is accepted — progress arrives on
`/events`, so a long turn never holds a request open. A second message while a
turn is running gets a `409`.

Every SSE frame carries a monotonic `id`. A client that drops can reconnect
with `?from=<last id>` (or the standard `Last-Event-ID` header) and the gap is
replayed, so nothing is lost between reconnects.

The server binds to loopback by default. `--host` widens that, which exposes an
agent that can read your files — only do it deliberately.

Sessions live in memory for the lifetime of the process; nothing is written to
disk yet.

## Configuration

To switch between providers, drop a config file at
`~/.config/datacode/config.toml`. See
[examples/config/config.example.toml](examples/config/config.example.toml).

```bash
mkdir -p ~/.config/datacode
cp examples/config/config.example.toml ~/.config/datacode/config.toml
```

```bash
npx datacode -p subscription "..."   # pick a provider by name
```

## The system prompt is yours

The built-in prompt explains the tools and stops there. It carries no domain
vocabulary, no house style, and no opinion about what a good answer looks like —
those depend on your data and your team, so they are not this repository's to
decide.

Write your own and point the agent at it:

```bash
npx datacode -s ./my-prompt.md "..."
```

Or set it once in `config.toml`:

```toml
[agent]
system_prompt_file = "~/.config/datacode/system.md"
```

Your file replaces the built-in prompt entirely.

## Tools

| Tool | What it does |
|---|---|
| `list_files` | Lists parquet/csv/json files in the workspace |
| `describe_file` | Schema, row count, per-column statistics, sample rows |
| `query_local` | Runs DuckDB SQL (SELECT only) |

DuckDB reads parquet and csv directly with no conversion step, which is what
keeps `query_local` thin.

Queries reference files by relative path — `FROM 'sales.parquet'`. Each path is
checked against the workspace boundary before it is resolved, because paths
coming from the model are untrusted input. `query_local` also refuses
statements that write to disk; that guard is not a sandbox, and running write
queries properly is what the approval flow will be for.

## Layout

```
datacode/
├── packages/
│   ├── shared/     Types and protocol, no dependencies
│   ├── core/       Agent loop, provider abstraction, tools
│   ├── server/     HTTP + SSE API
│   └── cli/        Command-line entry point
└── examples/config/
```

Any editor integration lives in its own repository and talks to the server.

## Development

```bash
npm run build       # build every package
npm test            # run the tests
npm run typecheck   # types only
npm run dev         # rebuild on change
```

## License

MIT
