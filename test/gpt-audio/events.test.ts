import assert from "node:assert/strict";
import test from "node:test";
import {
  isAgentActivity,
  isDamagedEventLine,
  isOtherToolActivity,
  parseEventLine,
  readSoundCall,
  readTaskId,
  type CodexEvent,
  type SoundCallEvent,
} from "../../src/gpt-audio/codex/events.ts";
import {
  FIXTURE_TASK_ID,
  loadFixtureLines,
  soundCall,
} from "./helpers/codex-events.ts";

function parsed(line: string): CodexEvent {
  const event = parseEventLine(line);
  assert.ok(event !== undefined, `not an event: ${line}`);
  return event;
}

function soundCallsIn(name: "generate" | "fetch"): SoundCallEvent[] {
  return loadFixtureLines(name)
    .map((line) => readSoundCall(parsed(line)))
    .filter((call) => call !== undefined);
}

function textResult(...texts: string[]): unknown {
  return { content: texts.map((text) => ({ type: "text", text })) };
}

test("parseEventLine reads every line of the recorded runs", () => {
  const generate = loadFixtureLines("generate");
  const fetch = loadFixtureLines("fetch");
  assert.equal(generate.length, 20);
  assert.equal(fetch.length, 16);
  for (const line of [...generate, ...fetch]) {
    assert.deepEqual(parseEventLine(line), JSON.parse(line));
  }
});

test("parseEventLine accepts a line that still has its carriage return", () => {
  assert.deepEqual(parseEventLine('{"type":"turn.started"}\r'), {
    type: "turn.started",
  });
});

test("parseEventLine ignores lines that are not events", () => {
  const lines = [
    "",
    "  ",
    "not json",
    '{"type":"turn.started"',
    "null",
    "1",
    '"turn.started"',
    '[{"type":"turn.started"}]',
    "{}",
    '{"type":1}',
    '{"type":null}',
  ];
  for (const line of lines) {
    assert.equal(parseEventLine(line), undefined, JSON.stringify(line));
  }
});

test("parseEventLine keeps an event whose item is not an object, without the item", () => {
  for (const item of ["null", "1", '"item"', "[]"]) {
    assert.deepEqual(parseEventLine(`{"type":"turn.completed","item":${item}}`), {
      type: "turn.completed",
    });
  }
});

test("isDamagedEventLine recognizes the remains of an event line", () => {
  const [line = ""] = loadFixtureLines("generate");
  for (const damaged of [
    '{"type":',
    line.slice(0, -1),
    `  ${line.slice(0, 20)}`,
    `${line}${line}`,
    "{",
    "{}",
    '{"type":1}',
  ]) {
    assert.equal(isDamagedEventLine(damaged), true, damaged);
  }
  for (const noise of ["", "  ", "\r", "warning: x", "null", "[]", line.slice(1)]) {
    assert.equal(isDamagedEventLine(noise), false, noise);
  }
  for (const intact of [...loadFixtureLines("generate"), ` ${line}\r`]) {
    assert.equal(isDamagedEventLine(intact), false, intact);
  }
});

test("readSoundCall finds the one generation call of the recorded run", () => {
  const calls = soundCallsIn("generate");
  assert.equal(calls.length, 2);
  const [started, completed] = calls;
  assert.ok(started !== undefined && completed !== undefined);

  assert.equal(started.itemId, "item_8");
  assert.equal(started.kind, "generate");
  assert.equal(started.phase, "started");
  assert.equal(started.status, "in_progress");
  assert.equal(started.result, null);

  assert.equal(completed.itemId, "item_8");
  assert.equal(completed.kind, "generate");
  assert.equal(completed.phase, "completed");
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.arguments, started.arguments);
  assert.equal(readTaskId(completed.result), FIXTURE_TASK_ID);
});

test("readSoundCall finds the one result call of the recorded fetch", () => {
  const calls = soundCallsIn("fetch");
  assert.deepEqual(
    calls.map(({ itemId, kind, phase }) => ({ itemId, kind, phase })),
    [
      { itemId: "item_5", kind: "get_result", phase: "started" },
      { itemId: "item_5", kind: "get_result", phase: "completed" },
    ],
  );
  assert.deepEqual(calls[1]?.arguments, { task_id: FIXTURE_TASK_ID });
});

test("readSoundCall reads a tool name with an underscore like one with a dot", () => {
  for (const [name, kind] of [
    ["generate_audio", "generate"],
    ["get_audio_result", "get_result"],
    ["extend_audio", "other"],
    ["generate_audio_v2", "other"],
    ["", "other"],
  ] as const) {
    for (const phase of ["started", "completed"] as const) {
      const read = (tool: string): SoundCallEvent | undefined =>
        readSoundCall(parsed(soundCall({ id: "item_1", tool, phase })));
      const dotted = read(`sound.${name}`);
      assert.equal(dotted?.kind, kind, name);
      assert.deepEqual(read(`sound_${name}`), dotted, name);
    }
  }
});

test("readSoundCall widens neither the server nor the rest of the tool name", () => {
  const underscored = soundCall({
    id: "item_1",
    tool: "sound_generate_audio",
    phase: "started",
    server: "node_repl",
  });
  assert.equal(readSoundCall(parsed(underscored)), undefined);
  for (const tool of [
    "generate_audio",
    "soundgenerate_audio",
    "sound-generate_audio",
    "Sound_generate_audio",
    "my_sound_generate_audio",
  ]) {
    const event = parsed(soundCall({ id: "item_1", tool, phase: "started" }));
    assert.equal(readSoundCall(event), undefined, tool);
  }
});

test("readSoundCall counts every other sound tool as other", () => {
  for (const tool of [
    "sound.extend_audio",
    "sound.",
    "sound.generate_audio_v2",
    "sound.Generate_audio",
  ]) {
    const event = parsed(soundCall({ id: "item_1", tool, phase: "started" }));
    assert.equal(readSoundCall(event)?.kind, "other", tool);
  }
});

test("readSoundCall ignores tools of other servers and other tools", () => {
  const tool = "sound.generate_audio";
  const otherServer = soundCall({
    id: "item_1",
    tool,
    phase: "completed",
    server: "node_repl",
  });
  assert.equal(readSoundCall(parsed(otherServer)), undefined);

  const otherTool = soundCall({ id: "item_1", tool: "drive.search", phase: "started" });
  assert.equal(readSoundCall(parsed(otherTool)), undefined);
});

const SOUND_ITEM = {
  id: "item_1",
  type: "mcp_tool_call",
  server: "codex_apps",
  tool: "sound.generate_audio",
  status: "in_progress",
};

test("readSoundCall reads a Sound item under any event type", () => {
  const phases = [
    ["item.started", "started"],
    ["item.updated", "updated"],
    ["item.completed", "completed"],
    ["item.failed", "updated"],
    ["turn.completed", "updated"],
    ["surprise", "updated"],
  ] as const;
  for (const [type, phase] of phases) {
    const call = readSoundCall({ type, item: SOUND_ITEM });
    assert.equal(call?.phase, phase, type);
    assert.equal(call.itemId, "item_1", type);
  }
  assert.equal(readSoundCall({ type: "item.started" }), undefined);
});

test("readSoundCall reads a Sound item of any item type", () => {
  const expected = readSoundCall({ type: "item.completed", item: SOUND_ITEM });
  assert.equal(expected?.kind, "generate");
  const { type: _type, ...withoutType } = SOUND_ITEM;
  for (const item of [
    withoutType,
    { ...SOUND_ITEM, type: "app_tool_call" },
    { ...SOUND_ITEM, type: "tool_call" },
    { ...SOUND_ITEM, type: 7 },
  ]) {
    const call = readSoundCall({ type: "item.completed", item });
    assert.deepEqual(call, expected, JSON.stringify(item));
  }
});

test("readSoundCall keeps a Sound call that has no usable id", () => {
  const { id: _id, ...withoutId } = SOUND_ITEM;
  for (const item of [
    withoutId,
    { ...withoutId, id: null },
    { ...withoutId, id: 7 },
    { ...withoutId, id: "" },
  ]) {
    const call = readSoundCall({ type: "item.started", item });
    assert.equal(call?.itemId, null, JSON.stringify(item));
    assert.equal(call.kind, "generate");
  }
});

test("readSoundCall reports a status it does not know as unknown", () => {
  const options = { id: "item_1", tool: "sound.generate_audio" } as const;
  const statuses = [
    ["in_progress", "in_progress"],
    ["completed", "completed"],
    ["failed", "failed"],
    ["cancelled", "unknown"],
    ["", "unknown"],
  ] as const;
  for (const [status, expected] of statuses) {
    const event = parsed(soundCall({ ...options, phase: "completed", status }));
    assert.equal(readSoundCall(event)?.status, expected, status);
  }
});

test("isAgentActivity recognizes collaboration and sub-agent items only", () => {
  const withItem = (type: string): CodexEvent => ({
    type: "item.started",
    item: { id: "item_1", type },
  });
  assert.equal(isAgentActivity(withItem("collab_tool_call")), true);
  assert.equal(isAgentActivity(withItem("sub_agent_activity")), true);
  assert.equal(isAgentActivity(withItem("tool_call")), false);
  assert.equal(isAgentActivity(withItem("mcp_tool_call")), false);
  assert.equal(isAgentActivity({ type: "collab_tool_call" }), false);
  for (const name of ["generate", "fetch"] as const) {
    const events = loadFixtureLines(name).map(parsed);
    assert.equal(events.some(isAgentActivity), false, name);
  }
});

test("isOtherToolActivity recognizes every item that Codex does not need for a sound", () => {
  const onServer = (server: string, tool: string): Record<string, unknown> => ({
    type: "mcp_tool_call",
    server,
    tool,
  });
  const cases: Array<[item: Record<string, unknown>, expected: boolean]> = [
    [{ type: "command_execution", command: "ls" }, true],
    [{ type: "file_change" }, true],
    [{ type: "web_search", query: "x" }, true],
    [onServer("files", "read"), true],
    [onServer("files", "sound.generate_audio"), true],
    [onServer("codex_apps", "drive.search"), true],
    [{ type: "something_new" }, true],
    [{}, true],
    [{ type: 7 }, true],
    [{ type: "tool_call", tool: "image_generation" }, true],
    [{ type: "tool_call", tool: "view_image" }, true],
    [{ type: "tool_call", tool: "local_shell" }, true],
    [{ type: "tool_call", tool: "something_new" }, true],
    [{ type: "tool_call", tool: "exec_command" }, true],
    [{ type: "tool_call", tool: "Exec" }, true],
    [{ type: "tool_call", tool: "js", server: "node_repl" }, true],
    [{ type: "tool_call", tool: ["exec"] }, true],
    [{ type: "tool_call" }, true],
    [onServer("files", "exec"), true],

    [{ type: "agent_message", text: "x" }, false],
    [{ type: "reasoning" }, false],
    [{ type: "todo_list" }, false],
    [{ type: "error", message: "x" }, false],
    [{ type: "tool_call", tool: "exec" }, false],
    [{ type: "tool_call", tool: "wait" }, false],
    [{ type: "tool_call", tool: "tool_search" }, false],
    [onServer("node_repl", "js"), false],
    [onServer("codex_apps", "sound.generate_audio"), false],
    [onServer("codex_apps", "sound_extend_audio"), false],
    // Agents fail the run anyway.
    [{ type: "collab_tool_call" }, false],
    [{ type: "sub_agent_activity" }, false],
  ];
  for (const [item, expected] of cases) {
    for (const type of ["item.started", "item.completed", "surprise"]) {
      const event = { type, item: { id: "item_1", ...item } };
      assert.equal(isOtherToolActivity(event), expected, JSON.stringify(event));
    }
  }
  assert.equal(isOtherToolActivity({ type: "turn.completed" }), false);
  for (const name of ["generate", "fetch"] as const) {
    const events = loadFixtureLines(name).map(parsed);
    assert.equal(events.some(isOtherToolActivity), false, name);
  }
});

test("readTaskId accepts the ids the task id schema accepts", () => {
  for (const id of [
    `audiogen_${"a".repeat(16)}`,
    FIXTURE_TASK_ID,
    `audiogen_${"9f".repeat(32)}`,
  ]) {
    assert.equal(readTaskId(textResult(`Task ID: ${id}`)), id);
    assert.equal(readTaskId(textResult(`\n Task ID: ${id} \n`)), id);
  }
});

test("readTaskId reads every line of a text", () => {
  const line = `Task ID: ${FIXTURE_TASK_ID}`;
  for (const text of [
    // How a queued generation answers.
    `${line}\nStatus: queued`,
    `${line}\r\nStatus: queued\r\n`,
    `Status: queued\n\n  ${line}\t\nPoll again later.`,
    `${line}\n${line}`,
  ]) {
    assert.equal(
      readTaskId(textResult(text)),
      FIXTURE_TASK_ID,
      JSON.stringify(text),
    );
  }

  const other = `Task ID: audiogen_${"1".repeat(32)}`;
  assert.equal(readTaskId(textResult(`${line}\n${other}`)), null);
  assert.equal(readTaskId(textResult(`${line}\nStatus: queued`, other)), null);
});

test("readTaskId rejects anything but one whole task id line", () => {
  for (const text of [
    "Task ID: audiogen_xyz",
    `Task ID: audiogen_${"0".repeat(15)}`,
    `Task ID: audiogen_${"0".repeat(65)}`,
    `Task ID: audiogen_${"A".repeat(32)}`,
    `Task ID:${FIXTURE_TASK_ID}`,
    `task id: ${FIXTURE_TASK_ID}`,
    `Task ID: ${FIXTURE_TASK_ID}.`,
    // The label in the middle of a line, or cut off from its id.
    `Queued. Task ID: ${FIXTURE_TASK_ID}`,
    `Status: queued\nSee Task ID: ${FIXTURE_TASK_ID}\n`,
    `Task ID: ${FIXTURE_TASK_ID} Status: queued`,
    `Task ID:\n${FIXTURE_TASK_ID}`,
    FIXTURE_TASK_ID,
    "",
  ]) {
    assert.equal(readTaskId(textResult(text)), null, JSON.stringify(text));
  }
});

test("readTaskId needs the task id texts to agree", () => {
  const line = `Task ID: ${FIXTURE_TASK_ID}`;
  const other = `Task ID: audiogen_${"1".repeat(32)}`;
  assert.equal(readTaskId(textResult(line, other)), null);
  assert.equal(readTaskId(textResult(line, line)), FIXTURE_TASK_ID);
  assert.equal(readTaskId(textResult("Done.", line)), FIXTURE_TASK_ID);
});

test("readTaskId reads text items only and tolerates malformed results", () => {
  const text = `Task ID: ${FIXTURE_TASK_ID}`;
  for (const result of [
    undefined,
    null,
    text,
    [],
    {},
    { content: null },
    { content: text },
    { content: [null, 1, text, []] },
    { content: [{ type: "resource_link", text }] },
    { content: [{ type: "text" }, { type: "text", text: 1 }] },
  ]) {
    assert.equal(readTaskId(result), null, JSON.stringify(result));
  }
});
