import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Effort } from "./provider/types.ts";

export interface ProviderConfig {
  type: "anthropic";
  model?: string;
  /** Point at a proxy that speaks the same API. */
  baseUrl?: string;
  auth?: "api_key" | "oauth";
  /** Environment variable holding the API key. Defaults to ANTHROPIC_API_KEY. */
  apiKeyEnv?: string;
  /** Environment variable holding the OAuth token. Defaults to ANTHROPIC_AUTH_TOKEN. */
  tokenEnv?: string;
}

export interface Config {
  defaultProvider: string;
  providers: Record<string, ProviderConfig>;
  effort: Effort;
  /**
   * File containing the system prompt. Its contents replace the built-in one.
   * The prompt is yours to write; nothing ships with an opinionated default
   * beyond describing the tools.
   */
  systemPromptFile?: string;
}

const DEFAULT_CONFIG: Config = {
  defaultProvider: "anthropic",
  providers: { anthropic: { type: "anthropic" } },
  effort: "high",
};

export function defaultConfigPath(): string {
  const base =
    process.env["XDG_CONFIG_HOME"] ?? path.join(os.homedir(), ".config");
  return path.join(base, "datacode", "config.toml");
}

/**
 * Read the config file. With no file present, fall back to reading credentials
 * straight from the environment.
 */
export async function loadConfig(configPath?: string): Promise<Config> {
  const target = configPath ?? defaultConfigPath();

  let raw: string;
  try {
    raw = await fs.readFile(target, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return DEFAULT_CONFIG;
    }
    throw error;
  }

  const parsed = parseToml(expandEnv(raw)) as Record<string, unknown>;
  return normalize(parsed, target);
}

/** Read a system prompt from disk, expanding a leading `~`. */
export async function readSystemPrompt(file: string): Promise<string> {
  const resolved = file.startsWith("~/")
    ? path.join(os.homedir(), file.slice(2))
    : file;

  try {
    return (await fs.readFile(resolved, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`System prompt file not found: ${resolved}`);
    }
    throw error;
  }
}

/** Substitute `${VAR}` from the environment; unset names become empty. */
function expandEnv(text: string): string {
  return text.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) =>
    (process.env[name] ?? "").replaceAll('"', '\\"'),
  );
}

function normalize(parsed: Record<string, unknown>, source: string): Config {
  const providerSection = (parsed["provider"] ?? {}) as Record<string, unknown>;
  const { default: defaultName, ...rest } = providerSection;

  const providers: Record<string, ProviderConfig> = {};
  for (const [name, value] of Object.entries(rest)) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as Record<string, unknown>;
    const type = entry["type"] ?? "anthropic";

    if (type !== "anthropic") {
      throw new Error(
        `${source}: provider "${name}" has type="${String(type)}", which is not ` +
          `supported yet. Only type="anthropic" exists; point base_url at a ` +
          `proxy if you need to route through one.`,
      );
    }

    providers[name] = {
      type: "anthropic",
      model: optionalString(entry["model"]),
      baseUrl: optionalString(entry["base_url"]),
      auth: entry["auth"] === "oauth" ? "oauth" : "api_key",
      apiKeyEnv: optionalString(entry["api_key_env"]),
      tokenEnv: optionalString(entry["token_env"]),
    };
  }

  const agent = (parsed["agent"] ?? {}) as Record<string, unknown>;
  const shared = {
    effort: readEffort(agent),
    systemPromptFile: optionalString(agent["system_prompt_file"]),
  };

  if (Object.keys(providers).length === 0) {
    return { ...DEFAULT_CONFIG, ...shared };
  }

  const resolvedDefault =
    optionalString(defaultName) ?? Object.keys(providers)[0]!;

  if (!providers[resolvedDefault]) {
    throw new Error(
      `${source}: provider.default = "${resolvedDefault}" has no matching ` +
        `[provider.${resolvedDefault}] section.`,
    );
  }

  return { defaultProvider: resolvedDefault, providers, ...shared };
}

function readEffort(agent: Record<string, unknown>): Effort {
  const value = optionalString(agent["effort"]);
  const allowed: Effort[] = ["low", "medium", "high", "xhigh", "max"];
  return allowed.includes(value as Effort) ? (value as Effort) : "high";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
