import { createHash } from "node:crypto";
import { auditGeneration, type ExpectedGeneration } from "../codex/audit.ts";
import { buildGenerationPrompt } from "../codex/prompts.ts";
import type { GenerateAudioInput } from "../schemas.ts";
import { runJob } from "./job.ts";
import { buildFailureOutput, type AudioToolOutput } from "./result.ts";
import type { ToolCall, ToolContext } from "./types.ts";

/** Has Codex generate one sound, which is paid for, and publishes it. */
export async function generateAudio(
  input: GenerateAudioInput,
  context: ToolContext,
  call?: ToolCall,
): Promise<AudioToolOutput> {
  const {
    description,
    seconds,
    output_path: outputPath,
    workspace_root: workspaceRoot,
  } = input;
  let { seed } = input;
  try {
    seed ??= context.randomSeed();
  } catch (error) {
    call?.signal?.throwIfAborted();
    return buildFailureOutput({
      error,
      generationCalls: 0,
      taskId: null,
      recoverable: false,
    });
  }
  const expected: ExpectedGeneration = { description, seconds, seed };
  return runJob(
    {
      prompt: buildGenerationPrompt(expected),
      journalStart: {
        tool: "generate_audio",
        seconds,
        seed,
        descriptionSha256: createHash("sha256")
          .update(description, "utf8")
          .digest("hex"),
      },
      expectedGeneration: expected,
      audit: (facts) => auditGeneration(facts, expected),
      requestedSeconds: seconds,
      seed,
      ...(outputPath === undefined ? {} : { outputPath }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    },
    context,
    call,
  );
}
