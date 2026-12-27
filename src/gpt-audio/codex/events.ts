import { TASK_ID_PATTERN } from "../limits.ts";

/** One line of `codex exec --json`. Only `type` and the shape of `item` are checked. */
export type CodexEvent = {
  readonly type: string;
  readonly item?: Readonly<Record<string, unknown>>;
} & Readonly<Record<string, unknown>>;

export type SoundCallKind = "generate" | "get_result" | "other";

export interface SoundCallEvent {
  /** Null when the item has no usable id. */
  readonly itemId: string | null;
  readonly kind: SoundCallKind;
  /** "updated" for every event type other than item.started and item.completed. */
  readonly phase: "started" | "updated" | "completed";
  readonly status: "in_progress" | "completed" | "failed" | "unknown";
  /** Undefined when the item does not state its arguments. */
  readonly arguments: unknown;
  readonly result: unknown;
}

const SOUND_SERVER = "codex_apps";
/** Recorded with a dot; the instruction sheets name the tools with an underscore. */
const SOUND_TOOL_PREFIX = /^sound[._]/;
const GENERATION_TOOL = "generate_audio";
const TASK_ID_LABEL = "Task ID: ";

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function parseEventLine(line: string): CodexEvent | undefined {
  const value = parseJson(line);
  if (!isRecord(value)) return undefined;
  const { type, item, ...rest } = value;
  if (typeof type !== "string") return undefined;
  // An event with a malformed item still counts as an event of its type.
  return isRecord(item) ? { ...rest, type, item } : { ...rest, type };
}

/**
 * Whether a line looks like the remains of a JSON event. What it said is lost,
 * and it could have been a Sound call. Other unreadable lines are only noise.
 */
export function isDamagedEventLine(line: string): boolean {
  return line.trim().startsWith("{") && parseEventLine(line) === undefined;
}

function readPhase(eventType: string): SoundCallEvent["phase"] {
  switch (eventType) {
    case "item.started":
      return "started";
    case "item.completed":
      return "completed";
    default:
      return "updated";
  }
}

function readKind(tool: string): SoundCallKind {
  switch (tool.replace(SOUND_TOOL_PREFIX, "")) {
    case GENERATION_TOOL:
      return "generate";
    case "get_audio_result":
      return "get_result";
    default:
      return "other";
  }
}

function readStatus(status: unknown): SoundCallEvent["status"] {
  return status === "in_progress" || status === "completed" || status === "failed"
    ? status
    : "unknown";
}

/**
 * Reads an event of a Sound tool call; any other event gives undefined. Only the
 * item decides: an event type this code does not know, or an item without a
 * usable id, must not hide a paid call.
 */
export function readSoundCall(event: CodexEvent): SoundCallEvent | undefined {
  const item: unknown = event.item;
  if (!isRecord(item)) return undefined;
  const { id, type, server, tool } = item;
  if (type !== "mcp_tool_call" || server !== SOUND_SERVER) return undefined;
  if (typeof tool !== "string" || !SOUND_TOOL_PREFIX.test(tool)) return undefined;
  return {
    itemId: typeof id === "string" && id !== "" ? id : null,
    kind: readKind(tool),
    phase: readPhase(event.type),
    status: readStatus(item["status"]),
    arguments: item["arguments"],
    result: item["result"],
  };
}

/**
 * Whether an event names the generation tool without being a call that
 * readSoundCall recognizes: the trace of a generation in a spelling that this code
 * does not know.
 */
export function isUnrecognizedGeneration(event: CodexEvent): boolean {
  const item: unknown = event.item;
  if (!isRecord(item)) return false;
  const { tool } = item;
  return (
    typeof tool === "string" &&
    tool.includes(GENERATION_TOOL) &&
    readSoundCall(event) === undefined
  );
}

/** Tool calls made by other agents may not show up as events of their own. */
export function isAgentActivity(event: CodexEvent): boolean {
  const item: unknown = event.item;
  if (!isRecord(item)) return false;
  return item["type"] === "collab_tool_call" || item["type"] === "sub_agent_activity";
}

/** The object entries of a tool result's `content`; empty if there is none. */
export function readResultContent(
  result: unknown,
): ReadonlyArray<Readonly<Record<string, unknown>>> {
  const content = isRecord(result) ? result["content"] : undefined;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

/**
 * Every task id a result names on a line of its own ("Task ID: audiogen_..."). A
 * queued generation has more lines in the same text entry.
 */
export function readTaskIds(result: unknown): ReadonlySet<string> {
  const taskIds = new Set<string>();
  for (const { type, text } of readResultContent(result)) {
    if (type !== "text" || typeof text !== "string") continue;
    for (const line of text.split("\n").map((part) => part.trim())) {
      if (!line.startsWith(TASK_ID_LABEL)) continue;
      const taskId = line.slice(TASK_ID_LABEL.length);
      if (TASK_ID_PATTERN.test(taskId)) taskIds.add(taskId);
    }
  }
  return taskIds;
}

/** The task id of a result; null when it names none, or more than one. */
export function readTaskId(result: unknown): string | null {
  const [taskId, ...others] = readTaskIds(result);
  return taskId === undefined || others.length > 0 ? null : taskId;
}
