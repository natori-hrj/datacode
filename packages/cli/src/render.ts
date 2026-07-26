import type { AgentEvent } from "@datacode/shared";

const DIM = "[2m";
const CYAN = "[36m";
const RED = "[31m";
const RESET = "[0m";

const color = process.stdout.isTTY;
const paint = (code: string, text: string) =>
  color ? `${code}${text}${RESET}` : text;

/**
 * Draw agent events to the terminal.
 *
 * Other frontends consume the same events and differ only here, in how they
 * render them.
 */
export function renderEvent(event: AgentEvent): void {
  switch (event.type) {
    case "text_delta":
      process.stdout.write(event.text);
      break;

    case "tool_use":
      process.stdout.write(
        "\n" +
          paint(CYAN, `● ${event.name}`) +
          " " +
          paint(DIM, summarize(event.input)) +
          "\n",
      );
      break;

    case "tool_result": {
      const { output } = event;
      const mark = output.isError ? `✗ ${firstLine(output.content)}` : `✓ ${firstLine(output.content)}`;
      process.stdout.write(paint(output.isError ? RED : DIM, `  ${mark}`) + "\n");
      break;
    }

    case "turn_end":
      process.stdout.write(
        "\n" +
          paint(
            DIM,
            `[${event.usage.inputTokens} in / ${event.usage.outputTokens} out]`,
          ) +
          "\n",
      );
      break;

    case "error":
      process.stdout.write("\n" + paint(RED, `error: ${event.message}`) + "\n");
      break;
  }
}

function summarize(input: unknown): string {
  if (input === null || typeof input !== "object") return String(input);
  const values = Object.values(input as Record<string, unknown>)
    .map((value) => String(value).replaceAll(/\s+/g, " "))
    .join(" ");
  return truncate(values, 100);
}

function firstLine(text: string): string {
  return truncate(text.split("\n", 1)[0] ?? "", 100);
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}
