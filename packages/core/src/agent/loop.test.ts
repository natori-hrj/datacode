import { describe, expect, it } from "vitest";
import type { AgentEvent, ToolDefinition } from "@datacode/shared";
import type { LanguageModel, ModelRequest, ModelResponse } from "../provider/types.ts";
import { Agent } from "./loop.ts";

/** Returns canned responses in order and records the requests it received. */
class StubModel implements LanguageModel {
  readonly id = "stub:test";
  readonly requests: ModelRequest[] = [];
  #queue: ModelResponse[];

  constructor(responses: ModelResponse[]) {
    this.#queue = [...responses];
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.#queue.shift();
    if (!next) throw new Error("stub ran out of responses");
    return next;
  }
}

function textResponse(text: string): ModelResponse {
  return {
    content: [{ type: "text", text }],
    raw: [{ type: "text", text }],
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

function toolUseResponse(name: string, input: unknown): ModelResponse {
  return {
    content: [{ type: "tool_use", id: "tu_1", name, input }],
    // Mimics raw content with a reasoning block mixed in.
    raw: [
      { type: "thinking", thinking: "", signature: "sig_abc" },
      { type: "tool_use", id: "tu_1", name, input },
    ],
    stopReason: "tool_use",
    usage: { inputTokens: 1, outputTokens: 1 },
  };
}

function stubTool(
  overrides: Partial<ToolDefinition> & { name: string },
): ToolDefinition {
  return {
    description: "for tests",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    effect: "read",
    run: async () => ({ content: "ok" }),
    ...overrides,
  };
}

describe("Agent.run", () => {
  it("finishes in one round trip when no tool is called", async () => {
    // Arrange
    const model = new StubModel([textResponse("hello")]);
    const agent = new Agent({ model, tools: [] });
    const events: AgentEvent[] = [];

    // Act
    await agent.run("hi", (e) => events.push(e));

    // Assert
    expect(model.requests).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "turn_end",
      stopReason: "end_turn",
    });
  });

  it("runs the tool and loops with the result as a user turn", async () => {
    // Arrange
    const calls: unknown[] = [];
    const tool = stubTool({
      name: "query_local",
      run: async (input) => {
        calls.push(input);
        return { content: "3 rows", meta: { rowCount: 3 } };
      },
    });
    const model = new StubModel([
      toolUseResponse("query_local", { sql: "SELECT 1" }),
      textResponse("three rows"),
    ]);
    const agent = new Agent({ model, tools: [tool] });
    const events: AgentEvent[] = [];

    // Act
    await agent.run("count them", (e) => events.push(e));

    // Assert
    expect(calls).toEqual([{ sql: "SELECT 1" }]);
    expect(events.map((e) => e.type)).toEqual([
      "tool_use",
      "tool_result",
      "turn_end",
    ]);

    const [, toolResultTurn] = agent.messages.slice(1);
    expect(toolResultTurn).toMatchObject({
      role: "user",
      content: [{ type: "tool_result", toolUseId: "tu_1", isError: false }],
    });
  });

  it("sends the assistant turn's raw content back unchanged", async () => {
    // Rebuilding it would break the reasoning block's signature.
    const model = new StubModel([
      toolUseResponse("noop", {}),
      textResponse("done"),
    ]);
    const agent = new Agent({ model, tools: [stubTool({ name: "noop" })] });

    await agent.run("go", () => {});

    const assistantTurn = agent.messages.find((m) => m.role === "assistant");
    expect(assistantTurn?.raw).toEqual([
      { type: "thinking", thinking: "", signature: "sig_abc" },
      { type: "tool_use", id: "tu_1", name: "noop", input: {} },
    ]);
  });

  it("reports an unknown tool to the model instead of throwing", async () => {
    const model = new StubModel([
      toolUseResponse("does_not_exist", {}),
      textResponse("sorry"),
    ]);
    const agent = new Agent({ model, tools: [] });
    const events: AgentEvent[] = [];

    await agent.run("go", (e) => events.push(e));

    expect(events.find((e) => e.type === "tool_result")).toMatchObject({
      output: { isError: true, content: expect.stringContaining("No such tool") },
    });
  });

  it("keeps looping when a tool throws, passing the error to the model", async () => {
    const model = new StubModel([
      toolUseResponse("boom", {}),
      textResponse("recovered"),
    ]);
    const agent = new Agent({
      model,
      tools: [
        stubTool({
          name: "boom",
          run: async () => {
            throw new Error("no such file");
          },
        }),
      ],
    });
    const events: AgentEvent[] = [];

    await agent.run("go", (e) => events.push(e));

    expect(events.find((e) => e.type === "tool_result")).toMatchObject({
      output: { isError: true, content: expect.stringContaining("no such file") },
    });
    expect(events.at(-1)?.type).toBe("turn_end");
  });

  it("uses the built-in prompt unless one is supplied", async () => {
    const model = new StubModel([textResponse("hi")]);
    await new Agent({ model, tools: [] }).run("hi", () => {});

    expect(model.requests[0]?.system).toContain("You are DataCode");
  });

  it("replaces the built-in prompt entirely when one is supplied", async () => {
    const model = new StubModel([textResponse("hi")]);
    const agent = new Agent({ model, tools: [], system: "Answer in Finnish." });

    await agent.run("hi", () => {});

    expect(model.requests[0]?.system).toBe("Answer in Finnish.");
    expect(model.requests[0]?.system).not.toContain("You are DataCode");
  });

  describe("approval", () => {
    it("does not run a write tool when no approver is configured", async () => {
      let ran = false;
      const model = new StubModel([
        toolUseResponse("write_file", { path: "x" }),
        textResponse("not approved"),
      ]);
      const agent = new Agent({
        model,
        tools: [
          stubTool({
            name: "write_file",
            effect: "write",
            run: async () => {
              ran = true;
              return { content: "written" };
            },
          }),
        ],
      });

      await agent.run("write it", () => {});

      expect(ran).toBe(false);
    });

    it("runs a write tool once the approver says yes", async () => {
      let ran = false;
      const model = new StubModel([
        toolUseResponse("write_file", { path: "x" }),
        textResponse("written"),
      ]);
      const agent = new Agent({
        model,
        tools: [
          stubTool({
            name: "write_file",
            effect: "write",
            run: async () => {
              ran = true;
              return { content: "written" };
            },
          }),
        ],
        approve: async () => true,
      });

      await agent.run("write it", () => {});

      expect(ran).toBe(true);
    });

    it("never asks for approval on a read tool", async () => {
      let asked = false;
      const model = new StubModel([
        toolUseResponse("query_local", {}),
        textResponse("done"),
      ]);
      const agent = new Agent({
        model,
        tools: [stubTool({ name: "query_local", effect: "read" })],
        approve: async () => {
          asked = true;
          return true;
        },
      });

      await agent.run("read it", () => {});

      expect(asked).toBe(false);
    });
  });

  describe("abort", () => {
    it("ends the turn without calling the model when already aborted", async () => {
      const model = new StubModel([textResponse("never sent")]);
      const agent = new Agent({ model, tools: [] });
      const events: AgentEvent[] = [];

      await agent.run("go", (e) => events.push(e), {
        signal: AbortSignal.abort(),
      });

      expect(model.requests).toHaveLength(0);
      expect(events).toEqual([
        {
          type: "turn_end",
          stopReason: "aborted",
          usage: { inputTokens: 0, outputTokens: 0 },
        },
      ]);
    });

    it("still returns a tool_result for every tool_use it was given", async () => {
      // The API rejects a turn where a tool_use has no matching tool_result,
      // so an abort mid-way must not leave the conversation unresumable.
      const controller = new AbortController();
      const model = new StubModel([
        {
          content: [
            { type: "tool_use", id: "tu_1", name: "slow", input: {} },
            { type: "tool_use", id: "tu_2", name: "slow", input: {} },
          ],
          raw: [],
          stopReason: "tool_use",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]);
      const agent = new Agent({
        model,
        tools: [
          stubTool({
            name: "slow",
            run: async () => {
              controller.abort(); // aborts partway through the batch
              return { content: "done" };
            },
          }),
        ],
      });

      await agent.run("go", () => {}, { signal: controller.signal });

      const lastTurn = agent.messages.at(-1)!;
      expect(lastTurn.role).toBe("user");
      expect(lastTurn.content).toHaveLength(2);
      expect(lastTurn.content.map((b) => b.type)).toEqual([
        "tool_result",
        "tool_result",
      ]);
      // The second one never ran, but the model is still told what happened.
      expect(lastTurn.content[1]).toMatchObject({
        toolUseId: "tu_2",
        isError: true,
      });
    });

    it("treats a rejected request as an abort rather than an error", async () => {
      const controller = new AbortController();
      controller.abort();

      const model: LanguageModel = {
        id: "stub:aborting",
        generate: async () => {
          throw new Error("The operation was aborted");
        },
      };
      const agent = new Agent({ model, tools: [] });
      const events: AgentEvent[] = [];

      await agent.run("go", (e) => events.push(e), {
        signal: controller.signal,
      });

      expect(events.at(-1)).toMatchObject({ stopReason: "aborted" });
      expect(events.some((e) => e.type === "error")).toBe(false);
    });

    it("propagates a genuine failure instead of hiding it as an abort", async () => {
      const model: LanguageModel = {
        id: "stub:failing",
        generate: async () => {
          throw new Error("rate limited");
        },
      };
      const agent = new Agent({ model, tools: [] });

      await expect(agent.run("go", () => {})).rejects.toThrow("rate limited");
    });
  });

  it("stops and reports once the tool-call ceiling is reached", async () => {
    const model = new StubModel(
      Array.from({ length: 5 }, () => toolUseResponse("noop", {})),
    );
    const agent = new Agent({
      model,
      tools: [stubTool({ name: "noop" })],
      maxIterations: 3,
    });
    const events: AgentEvent[] = [];

    await agent.run("forever", (e) => events.push(e));

    expect(model.requests).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("Stopped after 3"),
    });
  });
});
