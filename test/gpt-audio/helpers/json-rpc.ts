import assert from "node:assert/strict";

export interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly error?: unknown;
}

/** Fails unless the line is one JSON-RPC message. */
export function parseJsonRpcLine(line: string): JsonRpcMessage {
  const message = JSON.parse(line) as JsonRpcMessage | null;
  assert.equal(message?.jsonrpc, "2.0", line);
  assert.ok(message.id !== undefined || typeof message.method === "string", line);
  return message;
}
