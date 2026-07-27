import type {
  AgentEvent,
  ContentBlock,
  Message,
  ToolDefinition,
} from "@datacode/shared";
import type { Effort, LanguageModel } from "../provider/types.ts";
import { DEFAULT_SYSTEM_PROMPT } from "./system-prompt.ts";

export interface AgentOptions {
  model: LanguageModel;
  tools: ToolDefinition[];
  /** Replaces the built-in prompt entirely. */
  system?: string;
  /** Ceiling on tool round trips, so a loop cannot run away. */
  maxIterations?: number;
  maxTokens?: number;
  effort?: Effort;
  /**
   * Called before running a tool that writes. Returning false skips the tool
   * and tells the model so. Without this, write tools never run.
   */
  approve?: (tool: ToolDefinition, input: unknown) => Promise<boolean>;
}

/**
 * The agent loop.
 *
 * Conversation state lives on the instance. Persisting it is a separate
 * concern that does not exist yet.
 */
export class Agent {
  readonly #options: Required<Omit<AgentOptions, "approve">> &
    Pick<AgentOptions, "approve">;
  readonly #toolsByName: Map<string, ToolDefinition>;
  readonly #messages: Message[] = [];

  constructor(options: AgentOptions) {
    this.#options = {
      system: DEFAULT_SYSTEM_PROMPT,
      maxIterations: 20,
      maxTokens: 16000,
      effort: "high",
      ...options,
    };
    this.#toolsByName = new Map(options.tools.map((t) => [t.name, t]));
  }

  get messages(): readonly Message[] {
    return this.#messages;
  }

  get tools(): readonly ToolDefinition[] {
    return this.#options.tools;
  }

  /**
   * Handle one turn of user input, looping while the model keeps calling
   * tools and returning once it stops.
   *
   * Aborting stops the in-flight request and ends the turn. The conversation
   * is left intact, so the next turn continues from wherever it stopped.
   */
  async run(
    userInput: string,
    onEvent: (event: AgentEvent) => void,
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    const { signal } = options;

    this.#messages.push({
      role: "user",
      content: [{ type: "text", text: userInput }],
    });

    for (let iteration = 0; iteration < this.#options.maxIterations; iteration++) {
      if (signal?.aborted) return this.#abort(onEvent);

      let response;
      try {
        response = await this.#options.model.generate(
          {
            system: this.#options.system,
            messages: this.#messages,
            tools: this.#options.tools,
            maxTokens: this.#options.maxTokens,
            effort: this.#options.effort,
            ...(signal ? { signal } : {}),
          },
          (text) => onEvent({ type: "text_delta", text }),
        );
      } catch (error) {
        // An abort surfaces here as a rejected request, not as a return value.
        if (signal?.aborted) return this.#abort(onEvent);
        throw error;
      }

      this.#messages.push({
        role: "assistant",
        content: response.content,
        raw: response.raw,
      });

      const toolUses = response.content.filter(
        (block): block is Extract<ContentBlock, { type: "tool_use" }> =>
          block.type === "tool_use",
      );

      if (toolUses.length === 0) {
        onEvent({
          type: "turn_end",
          stopReason: response.stopReason,
          usage: response.usage,
        });
        return;
      }

      const results: ContentBlock[] = [];
      for (const toolUse of toolUses) {
        if (signal?.aborted) {
          // The model is owed a result for every tool_use block it emitted, or
          // the conversation cannot be resumed. Fill the rest in as aborted.
          results.push({
            type: "tool_result",
            toolUseId: toolUse.id,
            content: "Aborted by the user before this tool ran.",
            isError: true,
          });
          continue;
        }

        onEvent({
          type: "tool_use",
          id: toolUse.id,
          name: toolUse.name,
          input: toolUse.input,
        });

        const output = await this.#execute(toolUse.name, toolUse.input);

        onEvent({
          type: "tool_result",
          id: toolUse.id,
          name: toolUse.name,
          output,
        });

        results.push({
          type: "tool_result",
          toolUseId: toolUse.id,
          content: output.content,
          isError: output.isError ?? false,
        });
      }

      // Results from parallel tool calls go back as a single user turn.
      this.#messages.push({ role: "user", content: results });

      if (signal?.aborted) return this.#abort(onEvent);
    }

    onEvent({
      type: "error",
      message: `Stopped after ${this.#options.maxIterations} tool calls.`,
    });
  }

  #abort(onEvent: (event: AgentEvent) => void): void {
    onEvent({
      type: "turn_end",
      stopReason: "aborted",
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  }

  async #execute(name: string, input: unknown) {
    const tool = this.#toolsByName.get(name);
    if (!tool) {
      return { content: `No such tool: ${name}`, isError: true };
    }

    if (tool.effect === "write") {
      const approved = (await this.#options.approve?.(tool, input)) ?? false;
      if (!approved) {
        return {
          content: "The user did not approve this. Try another approach.",
          isError: true,
        };
      }
    }

    try {
      return await tool.run(input);
    } catch (error) {
      return {
        content: `Tool failed: ${(error as Error).message}`,
        isError: true,
      };
    }
  }
}
