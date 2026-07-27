import http from "node:http";
import type { Config } from "@datacode/core";
import {
  BusyError,
  SessionStore,
  type SessionFactory,
  type SessionRecord,
} from "./store.ts";

export interface ServerOptions {
  config: Config;
  /** Workspace used by sessions that do not name one. */
  workspaceRoot: string;
  port?: number;
  /** Loopback by default. Binding wider exposes the agent to the network. */
  host?: string;
  /** Overrides how sessions are built. Used by tests. */
  factory?: SessionFactory;
}

export interface RunningServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startServer(
  options: ServerOptions,
): Promise<RunningServer> {
  const store = new SessionStore({
    config: options.config,
    defaultWorkspace: options.workspaceRoot,
    ...(options.factory ? { factory: options.factory } : {}),
  });
  const host = options.host ?? "127.0.0.1";

  const server = http.createServer((req, res) => {
    handle(req, res, store).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: (error as Error).message });
      } else {
        res.end();
      }
    });
  });

  const port = await listen(server, options.port ?? 0, host);

  return {
    url: `http://${host}:${port}`,
    port,
    close: async () => {
      await store.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

async function handle(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: SessionStore,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";

  if (method === "GET" && path === "/health") {
    return sendJson(res, 200, { status: "ok" });
  }

  if (method === "GET" && path === "/sessions") {
    return sendJson(res, 200, { sessions: store.list() });
  }

  if (method === "POST" && path === "/session") {
    const body = await readJson(req);
    const record = await store.create(body as Record<string, never>);
    return sendJson(res, 201, describe(record));
  }

  const sessionRoute = path.match(/^\/session\/([^/]+)(\/[^/]*)?$/);
  if (sessionRoute) {
    const [, id, rest] = sessionRoute;
    const record = store.get(id!);
    if (!record) return sendJson(res, 404, { error: "No such session." });

    switch (`${method} ${rest ?? ""}`) {
      case "GET ":
        return sendJson(res, 200, describe(record));

      case "DELETE ":
        await store.delete(record.id);
        return sendJson(res, 200, { deleted: record.id });

      case "GET /events":
        return streamEvents(req, res, store, record, url);

      case "POST /message": {
        const body = (await readJson(req)) as { message?: unknown };
        if (typeof body.message !== "string" || body.message.trim() === "") {
          return sendJson(res, 400, { error: "message must be a non-empty string." });
        }
        try {
          // Returns as soon as the turn is accepted. Progress arrives on
          // /events, so a slow turn does not hold the request open.
          const turn = store.send(record, body.message);
          turn.catch(() => {}); // errors are published as events
          return sendJson(res, 202, { accepted: true });
        } catch (error) {
          if (error instanceof BusyError) {
            return sendJson(res, 409, { error: error.message });
          }
          throw error;
        }
      }

      case "POST /abort":
        return sendJson(res, 200, { aborted: store.abort(record) });

      default:
        return sendJson(res, 404, { error: "No such route." });
    }
  }

  if (method === "GET" && path === "/tools") {
    // Tools are identical across sessions until MCP servers can be attached
    // per session, so any session can answer. Create nothing just to ask.
    const [first] = store.list();
    if (!first) {
      return sendJson(res, 200, { tools: [], note: "Create a session first." });
    }
    const record = store.get(first.id)!;
    return sendJson(res, 200, { tools: toolSummaries(record) });
  }

  return sendJson(res, 404, { error: "No such route." });
}

// ---------------------------------------------------------------------------
// Server-sent events
// ---------------------------------------------------------------------------

function streamEvents(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: SessionStore,
  record: SessionRecord,
  url: URL,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    // Without this a proxy may sit on the stream waiting for it to fill.
    "X-Accel-Buffering": "no",
  });

  // A client that reconnects sends the last sequence number it saw, either as
  // ?from= or via the standard SSE header, and gets the gap replayed.
  const lastEventId = req.headers["last-event-id"];
  const fromParam = url.searchParams.get("from") ?? lastEventId;
  const from = Number.parseInt(String(fromParam ?? ""), 10);
  const replayFrom = Number.isFinite(from) ? from + 1 : 0;

  for (const stored of record.events.slice(replayFrom)) {
    writeEvent(res, stored.seq, stored.event);
  }

  const unsubscribe = store.subscribe(record, (stored) => {
    writeEvent(res, stored.seq, stored.event);
  });

  // Keeps intermediaries from closing an idle connection.
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15_000);

  const stop = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on("close", stop);
  req.on("error", stop);
}

function writeEvent(
  res: http.ServerResponse,
  seq: number,
  event: unknown,
): void {
  res.write(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function describe(record: SessionRecord) {
  return {
    id: record.id,
    createdAt: record.createdAt,
    workspaceRoot: record.workspaceRoot,
    providerId: record.providerId,
    running: record.running !== undefined,
    eventCount: record.events.length,
  };
}

function toolSummaries(record: SessionRecord) {
  // The agent owns its tool list; expose the shape a client needs to render.
  return record.session.agent.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    effect: tool.effect,
  }));
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

const MAX_BODY_BYTES = 1_000_000;

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large.");
    chunks.push(chunk as Buffer);
  }

  if (chunks.length === 0) return {};

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Request body is not valid JSON.");
  }
}

function listen(
  server: http.Server,
  port: number,
  host: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Server did not bind to a TCP port."));
        return;
      }
      server.removeListener("error", reject);
      resolve(address.port);
    });
  });
}

export { SessionStore, BusyError } from "./store.ts";
export type {
  SessionFactory,
  SessionRecord,
  SessionSummary,
  StoredEvent,
} from "./store.ts";
