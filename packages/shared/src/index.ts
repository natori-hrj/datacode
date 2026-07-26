/**
 * Types shared between the DataCode backend and its frontends.
 *
 * No implementation lives here. This package has no dependencies so that the
 * CLI, the TUI, and any future GUI can all agree on the same shapes.
 */

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type Role = "user" | "assistant";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      toolUseId: string;
      content: string;
      isError: boolean;
    };

export interface Message {
  role: Role;
  content: ContentBlock[];
  /**
   * The provider's own content array, kept verbatim.
   *
   * On assistant turns this is what gets sent back. Reasoning blocks come back
   * signed, so normalizing them and rebuilding the turn gets the request
   * rejected. The core never looks inside this.
   */
  raw?: unknown;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** How much damage a tool can do. Drives the approval policy. */
export type ToolEffect =
  /** Reads only. Safe to run without asking. */
  | "read"
  /** Writes somewhere. Requires approval. */
  | "write";

export interface ToolDefinition<TInput = unknown> {
  name: string;
  description: string;
  /** JSON Schema, passed straight through to the provider's tool definition. */
  inputSchema: Record<string, unknown>;
  effect: ToolEffect;
  run(input: TInput): Promise<ToolOutput>;
}

export interface ToolOutput {
  /** What the model sees. */
  content: string;
  isError?: boolean;
  /**
   * Metadata for the audit log.
   *
   * Row counts, column shapes, timings — never the query results themselves.
   */
  meta?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Agent events
// ---------------------------------------------------------------------------

/**
 * What the agent loop emits as it runs.
 *
 * These are the events a frontend renders. The same set is intended to go out
 * over SSE once there is a server to send them.
 */
export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; output: ToolOutput }
  | { type: "turn_end"; stopReason: string; usage: Usage }
  | { type: "error"; message: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}
