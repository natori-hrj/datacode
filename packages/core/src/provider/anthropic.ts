import Anthropic from "@anthropic-ai/sdk";
import type { ContentBlock, Message, ToolDefinition } from "@datacode/shared";
import type { LanguageModel, ModelRequest, ModelResponse } from "./types.ts";

/** Required when authenticating with an OAuth token instead of an API key. */
const OAUTH_BETA_HEADER = "oauth-2025-04-20";

export interface ResolvedAuth {
  /** null disables the SDK's own environment fallback. */
  apiKey: string | null;
  authToken: string | null;
  baseURL?: string;
}

/**
 * Decide which single credential to authenticate with.
 *
 * The SDK sends both an X-Api-Key and an Authorization header whenever both
 * values are set, and the API rejects that. It also falls back to the
 * environment for whichever option is left out, so omitting one is not enough
 * to disable it — the unused one has to be explicitly null.
 *
 * An OAuth token wins when both are available: it is the more deliberate
 * choice, since it only appears if someone ran `claude setup-token`.
 */
export function resolveAuth(
  options: AnthropicProviderOptions,
  env: NodeJS.ProcessEnv,
): ResolvedAuth {
  const authToken = options.authToken ?? env["ANTHROPIC_AUTH_TOKEN"];
  const apiKey = options.apiKey ?? env["ANTHROPIC_API_KEY"];
  const baseURL = options.baseUrl ?? env["ANTHROPIC_BASE_URL"];

  if (!authToken && !apiKey) {
    throw new Error(
      "No credentials found. Set ANTHROPIC_API_KEY, or run `claude setup-token` " +
        "and set ANTHROPIC_AUTH_TOKEN, or configure one under [provider.*] in " +
        "config.toml.",
    );
  }

  return {
    apiKey: authToken ? null : (apiKey ?? null),
    authToken: authToken ?? null,
    ...(baseURL ? { baseURL } : {}),
  };
}

export interface AnthropicProviderOptions {
  /** Defaults to claude-opus-5. */
  model?: string;
  /** Falls back to ANTHROPIC_API_KEY. */
  apiKey?: string;
  /**
   * OAuth token, as issued by `claude setup-token`.
   * Falls back to ANTHROPIC_AUTH_TOKEN.
   */
  authToken?: string;
  /** Point at a proxy. Falls back to ANTHROPIC_BASE_URL. */
  baseUrl?: string;
}

/**
 * Adapter for the official Anthropic SDK.
 *
 * Accepts an API key, an OAuth token, or a proxy URL — whichever the caller
 * has. All three are ordinary configuration; none of them are special-cased.
 */
export class AnthropicProvider implements LanguageModel {
  readonly id: string;

  readonly #client: Anthropic;
  readonly #model: string;

  constructor(options: AnthropicProviderOptions = {}) {
    this.#model = options.model ?? "claude-opus-5";
    this.id = `anthropic:${this.#model}`;

    const auth = resolveAuth(options, process.env);

    this.#client = new Anthropic({
      ...auth,
      // The OAuth flow needs this header; an API key does not.
      ...(auth.authToken
        ? { defaultHeaders: { "anthropic-beta": OAUTH_BETA_HEADER } }
        : {}),
    });
  }

  async generate(
    request: ModelRequest,
    onTextDelta?: (text: string) => void,
  ): Promise<ModelResponse> {
    const stream = this.#client.messages.stream(
      {
        model: this.#model,
        max_tokens: request.maxTokens,
        system: request.system,
        // Current models take adaptive thinking plus an effort level; the old
        // fixed token budget is gone.
        thinking: { type: "adaptive" },
        output_config: { effort: request.effort ?? "high" },
        tools: request.tools.map(toAnthropicTool),
        messages: request.messages.map(toAnthropicMessage),
      },
      request.signal ? { signal: request.signal } : undefined,
    );

    if (onTextDelta) {
      stream.on("text", onTextDelta);
    }

    const message = await stream.finalMessage();

    return {
      content: message.content.flatMap(fromAnthropicBlock),
      raw: message.content,
      stopReason: message.stop_reason ?? "unknown",
      usage: {
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadInputTokens: message.usage.cache_read_input_tokens ?? undefined,
        cacheCreationInputTokens:
          message.usage.cache_creation_input_tokens ?? undefined,
      },
    };
  }
}

function toAnthropicTool(tool: ToolDefinition): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool.InputSchema,
  };
}

function toAnthropicMessage(message: Message): Anthropic.MessageParam {
  // Assistant turns go back untouched so the reasoning blocks keep their
  // signatures.
  if (message.role === "assistant" && message.raw !== undefined) {
    return {
      role: "assistant",
      content: message.raw as Anthropic.ContentBlockParam[],
    };
  }

  return {
    role: message.role,
    content: message.content.map((block): Anthropic.ContentBlockParam => {
      switch (block.type) {
        case "text":
          return { type: "text", text: block.text };
        case "tool_use":
          return {
            type: "tool_use",
            id: block.id,
            name: block.name,
            input: block.input,
          };
        case "tool_result":
          return {
            type: "tool_result",
            tool_use_id: block.toolUseId,
            content: block.content,
            is_error: block.isError,
          };
      }
    }),
  };
}

/**
 * Reasoning blocks are dropped from the normalized content. Carrying them to
 * the next turn is what `ModelResponse.raw` is for.
 */
function fromAnthropicBlock(block: Anthropic.ContentBlock): ContentBlock[] {
  switch (block.type) {
    case "text":
      return [{ type: "text", text: block.text }];
    case "tool_use":
      return [
        { type: "tool_use", id: block.id, name: block.name, input: block.input },
      ];
    default:
      return [];
  }
}
