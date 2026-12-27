import { auditFetch } from "../codex/audit.ts";
import { buildFetchPrompt } from "../codex/prompts.ts";
import { AppError, audioError } from "../errors.ts";
import { JOURNAL_UNREADABLE_MESSAGE, type RunJournal } from "../runs/journal.ts";
import type { FetchAudioResultInput } from "../schemas.ts";
import { runJob } from "./job.ts";
import { buildFailureOutput, type AudioToolOutput } from "./result.ts";
import type { ToolCall, ToolContext } from "./types.ts";

/**
 * Has Codex get the sound of an earlier generation again, without a new one, and
 * publishes it. Only for tasks that the journal accepts as fetchable. Rejects only
 * when cancelled, with the signal's reason.
 */
export async function fetchAudioResult(
  input: FetchAudioResultInput,
  context: ToolContext,
  call: ToolCall = {},
): Promise<AudioToolOutput> {
  const {
    task_id: taskId,
    output_path: outputPath,
    workspace_root: workspaceRoot,
  } = input;
  const { signal } = call;
  const refuse = (error: AppError, recoverable: boolean): AudioToolOutput =>
    buildFailureOutput({ error, generationCalls: 0, taskId, recoverable });

  signal?.throwIfAborted();
  let requested: Awaited<ReturnType<RunJournal["findFetchable"]>>;
  try {
    requested = await context.journal.findFetchable(taskId);
  } catch {
    signal?.throwIfAborted();
    // This says nothing about the task, and trying again later needs no generation.
    return refuse(
      new AppError("CONFIG_INVALID", JOURNAL_UNREADABLE_MESSAGE),
      true,
    );
  }
  signal?.throwIfAborted();
  if (requested === undefined) {
    return refuse(audioError("TASK_NOT_RECOVERABLE"), false);
  }

  return runJob(
    {
      prompt: buildFetchPrompt(taskId),
      journalStart: { tool: "fetch_audio_result", taskId },
      fetchTaskId: taskId,
      audit: (facts) => auditFetch(facts, taskId),
      requestedSeconds: requested.seconds,
      seed: requested.seed,
      ...(outputPath === undefined ? {} : { outputPath }),
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
    },
    context,
    call,
  );
}
