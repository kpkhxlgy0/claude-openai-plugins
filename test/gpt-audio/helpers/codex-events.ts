import { readFileSync } from "node:fs";

const FIXTURES = new URL("../fixtures/", import.meta.url);

export const FIXTURE_HOST = "sdmntpreastus2.oaiusercontent.com";
export const FIXTURE_TASK_ID: string = `audiogen_${"0".repeat(32)}`;

const DEFAULT_WAV = {
  size: 192_044,
  url: "https://" + FIXTURE_HOST + "/REDACTED?sig=REDACTED",
};

/** The lines of a recorded `codex exec --json` run, without the final newline. */
export function loadFixtureLines(name: "generate" | "fetch"): string[] {
  const text = readFileSync(new URL(`${name}.events.jsonl`, FIXTURES), "utf8");
  return text.split("\n").filter((line) => line !== "");
}

/**
 * One event line of a Sound tool call, shaped like the recorded ones.
 *
 * A started call has no result. A completed one carries a WAV link and a task id
 * text unless `wav` or `taskId` is null, and has status "completed" unless told
 * otherwise. Status "failed" carries an error in place of the result. A `queued`
 * one has no WAV yet, and says so on a second line of the task id text. No such
 * answer was ever recorded: its shape is an assumption.
 */
export function soundCall(options: {
  id: string;
  tool: string;
  phase: "started" | "completed";
  status?: string;
  arguments?: unknown;
  taskId?: string | null;
  wav?: { size: number; url: string } | null;
  queued?: boolean;
  server?: string;
}): string {
  const {
    id,
    tool,
    phase,
    status = phase === "started" ? "in_progress" : "completed",
    arguments: callArguments = {},
    taskId = FIXTURE_TASK_ID,
    queued = false,
    wav = queued ? null : DEFAULT_WAV,
    server = "codex_apps",
  } = options;

  const content: unknown[] = [];
  if (wav !== null) {
    content.push({
      type: "resource_link",
      uri: `sediment://file_${"0".repeat(32)}`,
      name: "music-1s-000000000000.wav",
      mimeType: "audio/wav",
      size: wav.size,
      _meta: { "openai/downloadUrl": wav.url },
    });
  }
  if (taskId !== null) {
    const text = `Task ID: ${taskId}${queued ? "\nStatus: queued" : ""}`;
    content.push({ type: "text", text });
  }

  const failed = status === "failed";
  return JSON.stringify({
    type: `item.${phase}`,
    item: {
      id,
      type: "mcp_tool_call",
      server,
      tool,
      arguments: callArguments,
      result:
        phase === "started" || failed ? null : { content, structured_content: null },
      error: failed ? { message: "tool call failed" } : null,
      status,
    },
  });
}

/**
 * Wraps event lines in the thread and turn events of a whole run. The two
 * options are independent: `failed` adds a turn.failed event (default false) and
 * `completed` adds the final turn.completed event (default true).
 */
export function envelope(
  lines: readonly string[],
  options: { failed?: boolean; completed?: boolean } = {},
): string[] {
  const { failed = false, completed = true } = options;
  const wrapped = [
    JSON.stringify({
      type: "thread.started",
      thread_id: "00000000-0000-0000-0000-000000000000",
    }),
    JSON.stringify({ type: "turn.started" }),
    ...lines,
  ];
  if (failed) {
    wrapped.push(
      JSON.stringify({ type: "turn.failed", error: { message: "turn failed" } }),
    );
  }
  if (completed) {
    wrapped.push(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
      }),
    );
  }
  return wrapped;
}
