import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "@datacode/shared";
import type { Config, Session } from "@datacode/core";
import { startServer, type RunningServer } from "./index.ts";
import type { SessionFactory } from "./store.ts";

const CONFIG: Config = {
  defaultProvider: "stub",
  providers: { stub: { type: "anthropic" } },
  effort: "high",
};

/**
 * A session whose agent replays a scripted set of events instead of calling a
 * model. `hold` lets a test keep a turn running so it can be aborted.
 */
function stubFactory(script: {
  events?: AgentEvent[];
  hold?: boolean;
}): SessionFactory {
  return async ({ workspaceRoot }) => {
    const agent = {
      tools: [
        {
          name: "query_local",
          description: "Run DuckDB SQL",
          effect: "read" as const,
          inputSchema: {},
          run: async () => ({ content: "" }),
        },
      ],
      messages: [],
      async run(
        _input: string,
        onEvent: (event: AgentEvent) => void,
        options: { signal?: AbortSignal } = {},
      ) {
        for (const event of script.events ?? []) onEvent(event);

        if (script.hold) {
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) return resolve();
            options.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
          onEvent({
            type: "turn_end",
            stopReason: "aborted",
            usage: { inputTokens: 0, outputTokens: 0 },
          });
        }
      },
    };

    return {
      agent,
      workspace: { root: workspaceRoot, resolve: async (p: string) => p, relative: (p: string) => p },
      providerId: "stub:test",
      close: async () => {},
    } as unknown as Session;
  };
}

let server: RunningServer | undefined;

async function start(factory: SessionFactory): Promise<string> {
  server = await startServer({
    config: CONFIG,
    workspaceRoot: "/tmp",
    port: 0,
    factory,
  });
  return server.url;
}

afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function createSessionOn(url: string): Promise<string> {
  const res = await fetch(`${url}/session`, { method: "POST" });
  const body = (await res.json()) as { id: string };
  return body.id;
}

describe("session lifecycle", () => {
  it("creates, fetches, lists and deletes a session", async () => {
    // Arrange
    const url = await start(stubFactory({}));

    // Act
    const created = await fetch(`${url}/session`, { method: "POST" });
    const session = (await created.json()) as { id: string; providerId: string };

    // Assert
    expect(created.status).toBe(201);
    expect(session.providerId).toBe("stub:test");

    const fetched = await fetch(`${url}/session/${session.id}`);
    expect(fetched.status).toBe(200);

    const listed = await (await fetch(`${url}/sessions`)).json();
    expect((listed as { sessions: unknown[] }).sessions).toHaveLength(1);

    const deleted = await fetch(`${url}/session/${session.id}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);

    const afterDelete = await fetch(`${url}/session/${session.id}`);
    expect(afterDelete.status).toBe(404);
  });

  it("returns 404 for an unknown session", async () => {
    const url = await start(stubFactory({}));

    const res = await fetch(`${url}/session/does-not-exist`);

    expect(res.status).toBe(404);
  });
});

describe("POST /session/:id/message", () => {
  it("accepts the turn without waiting for it to finish", async () => {
    const url = await start(
      stubFactory({ events: [{ type: "text_delta", text: "hi" }] }),
    );
    const id = await createSessionOn(url);

    const res = await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "hello" }),
    });

    expect(res.status).toBe(202);
  });

  it.each([
    ["missing", {}],
    ["empty", { message: "   " }],
    ["not a string", { message: 42 }],
  ])("rejects a %s message with 400", async (_label, body) => {
    const url = await start(stubFactory({}));
    const id = await createSessionOn(url);

    const res = await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(400);
  });

  it("rejects a second turn while one is running", async () => {
    const url = await start(stubFactory({ hold: true }));
    const id = await createSessionOn(url);

    await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "first" }),
    });
    const second = await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "second" }),
    });

    expect(second.status).toBe(409);

    await fetch(`${url}/session/${id}/abort`, { method: "POST" });
  });
});

describe("POST /session/:id/abort", () => {
  it("stops a running turn", async () => {
    const url = await start(stubFactory({ hold: true }));
    const id = await createSessionOn(url);

    await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "go" }),
    });
    const aborted = await fetch(`${url}/session/${id}/abort`, {
      method: "POST",
    });

    expect(await aborted.json()).toEqual({ aborted: true });

    // The turn ends, so the session stops reporting itself as running.
    await waitFor(async () => {
      const state = (await (await fetch(`${url}/session/${id}`)).json()) as {
        running: boolean;
      };
      return state.running === false;
    });
  });

  it("reports false when nothing is running", async () => {
    const url = await start(stubFactory({}));
    const id = await createSessionOn(url);

    const res = await fetch(`${url}/session/${id}/abort`, { method: "POST" });

    expect(await res.json()).toEqual({ aborted: false });
  });
});

describe("GET /session/:id/events", () => {
  it("replays everything already emitted to a client that connects late", async () => {
    // The turn finishes before anyone subscribes; the events must still arrive.
    const url = await start(
      stubFactory({
        events: [
          { type: "text_delta", text: "one" },
          { type: "text_delta", text: "two" },
        ],
      }),
    );
    const id = await createSessionOn(url);

    await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "go" }),
    });
    await waitFor(async () => {
      const state = (await (await fetch(`${url}/session/${id}`)).json()) as {
        eventCount: number;
      };
      return state.eventCount >= 2;
    });

    const events = await readEvents(`${url}/session/${id}/events`, 2);

    expect(events.map((e) => e.data)).toEqual([
      { type: "text_delta", text: "one" },
      { type: "text_delta", text: "two" },
    ]);
  });

  it("resumes from ?from= so a reconnecting client skips what it has", async () => {
    const url = await start(
      stubFactory({
        events: [
          { type: "text_delta", text: "one" },
          { type: "text_delta", text: "two" },
          { type: "text_delta", text: "three" },
        ],
      }),
    );
    const id = await createSessionOn(url);

    await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "go" }),
    });
    await waitFor(async () => {
      const state = (await (await fetch(`${url}/session/${id}`)).json()) as {
        eventCount: number;
      };
      return state.eventCount >= 3;
    });

    // Saw up to seq 0; expect to pick up at seq 1.
    const events = await readEvents(`${url}/session/${id}/events?from=0`, 2);

    expect(events.map((e) => e.id)).toEqual([1, 2]);
    expect(events[0]?.data).toEqual({ type: "text_delta", text: "two" });
  });

  it("carries a monotonic id on every event, for resuming", async () => {
    const url = await start(
      stubFactory({
        events: [
          { type: "text_delta", text: "a" },
          { type: "text_delta", text: "b" },
        ],
      }),
    );
    const id = await createSessionOn(url);

    await fetch(`${url}/session/${id}/message`, {
      method: "POST",
      body: JSON.stringify({ message: "go" }),
    });
    await waitFor(async () => {
      const state = (await (await fetch(`${url}/session/${id}`)).json()) as {
        eventCount: number;
      };
      return state.eventCount >= 2;
    });

    const events = await readEvents(`${url}/session/${id}/events`, 2);

    expect(events.map((e) => e.id)).toEqual([0, 1]);
  });
});

describe("GET /tools", () => {
  it("lists the tools once a session exists", async () => {
    const url = await start(stubFactory({}));
    await createSessionOn(url);

    const body = (await (await fetch(`${url}/tools`)).json()) as {
      tools: { name: string; effect: string }[];
    };

    expect(body.tools).toEqual([
      { name: "query_local", description: "Run DuckDB SQL", effect: "read" },
    ]);
  });
});

describe("GET /health", () => {
  it("responds without a session", async () => {
    const url = await start(stubFactory({}));

    const res = await fetch(`${url}/health`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read `count` SSE frames, then close the connection. */
async function readEvents(
  url: string,
  count: number,
): Promise<{ id: number; data: unknown }[]> {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  const collected: { id: number; data: unknown }[] = [];
  let buffer = "";

  try {
    while (collected.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let split: number;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);

        const idLine = frame.match(/^id: (\d+)$/m);
        const dataLine = frame.match(/^data: (.*)$/m);
        if (idLine && dataLine) {
          collected.push({
            id: Number(idLine[1]),
            data: JSON.parse(dataLine[1]!),
          });
        }
      }
    }
  } finally {
    controller.abort();
  }

  return collected;
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Timed out waiting for condition");
}
