import type { ContentBlock, Message, ToolDefinition, Usage } from "@datacode/shared";

/**
 * How hard the model should think. Each adapter maps this onto whatever its
 * provider calls the same idea.
 */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRequest {
  system: string;
  messages: Message[];
  tools: ToolDefinition[];
  maxTokens: number;
  effort?: Effort;
  /** Aborts the request while it is in flight. */
  signal?: AbortSignal;
}

export interface ModelResponse {
  /** Text and tool_use only. tool_result blocks belong to the user turn. */
  content: ContentBlock[];
  /** The provider's own content array, sent back verbatim on the next turn. */
  raw: unknown;
  stopReason: string;
  usage: Usage;
}

/**
 * The provider abstraction.
 *
 * The core depends on this and nothing else. Streaming formats and the quirks
 * of each provider's tool calling get absorbed by the adapters.
 */
export interface LanguageModel {
  /** Identifier for logs and audit records, e.g. "anthropic:claude-opus-5". */
  readonly id: string;

  generate(
    request: ModelRequest,
    onTextDelta?: (text: string) => void,
  ): Promise<ModelResponse>;
}
