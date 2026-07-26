import { Agent } from "./agent/loop.ts";
import type { Config, ProviderConfig } from "./config.ts";
import { readSystemPrompt } from "./config.ts";
import { DuckDB } from "./duckdb.ts";
import { AnthropicProvider } from "./provider/anthropic.ts";
import type { LanguageModel } from "./provider/types.ts";
import { createLocalTools } from "./tools/local.ts";
import { Workspace } from "./workspace.ts";

export interface Session {
  agent: Agent;
  workspace: Workspace;
  /** Model identifier, for logs and audit records. */
  providerId: string;
  close(): Promise<void>;
}

export interface CreateSessionOptions {
  config: Config;
  workspaceRoot: string;
  /** Provider name from the config. Defaults to provider.default. */
  provider?: string;
  /** Override the model id. */
  model?: string;
  /**
   * System prompt file. Takes precedence over agent.system_prompt_file in the
   * config. With neither set, the built-in prompt is used.
   */
  systemPromptFile?: string;
}

/**
 * Assemble a runnable session from a config.
 */
export async function createSession(
  options: CreateSessionOptions,
): Promise<Session> {
  const { config } = options;
  const providerName = options.provider ?? config.defaultProvider;
  const providerConfig = config.providers[providerName];

  if (!providerConfig) {
    throw new Error(
      `No provider named "${providerName}" in the config. ` +
        `Available: ${Object.keys(config.providers).join(", ") || "(none)"}`,
    );
  }

  const promptFile = options.systemPromptFile ?? config.systemPromptFile;
  const system = promptFile ? await readSystemPrompt(promptFile) : undefined;

  const model = buildProvider(providerConfig, options.model);
  const workspace = new Workspace(options.workspaceRoot);
  const duckdb = new DuckDB();

  const agent = new Agent({
    model,
    tools: createLocalTools(workspace, duckdb),
    effort: config.effort,
    ...(system ? { system } : {}),
  });

  return {
    agent,
    workspace,
    providerId: model.id,
    close: () => duckdb.close(),
  };
}

function buildProvider(
  config: ProviderConfig,
  modelOverride?: string,
): LanguageModel {
  const useOAuth = config.auth === "oauth";

  const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  const authToken = config.tokenEnv ? process.env[config.tokenEnv] : undefined;

  if (config.apiKeyEnv && !useOAuth && !apiKey) {
    throw new Error(
      `${config.apiKeyEnv} is not set (referenced by api_key_env in config.toml).`,
    );
  }
  if (config.tokenEnv && useOAuth && !authToken) {
    throw new Error(
      `${config.tokenEnv} is not set (referenced by token_env in config.toml).`,
    );
  }

  return new AnthropicProvider({
    model: modelOverride ?? config.model,
    baseUrl: config.baseUrl,
    // Never send both; the request is rejected if an API key and a bearer
    // token arrive together.
    ...(useOAuth ? { authToken } : { apiKey }),
  });
}
