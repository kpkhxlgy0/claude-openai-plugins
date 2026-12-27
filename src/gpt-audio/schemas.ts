import { z } from "zod";
import { isUnsafeTextCharacter } from "../shared/unsafe-text-characters.ts";
import { MAX_SEED, TASK_ID_PATTERN } from "./limits.ts";

// The server states these limits in the tool descriptions, too.
export const DESCRIPTION_MAX_CODE_POINTS = 2000;
export const MIN_SECONDS = 0.1;
export const MAX_SECONDS = 180;
export const SECONDS_STEP = 0.1;

// A whole number, unlike the step: only a division by it gives the double that is
// closest to each step, such as 0.3 instead of 0.30000000000000004.
const STEPS_PER_SECOND = Math.round(1 / SECONDS_STEP);
const SECONDS_STEP_TOLERANCE = 1e-9;
const OUTPUT_PATH_MAX = 1024;
const WORKSPACE_ROOT_MAX = 4096;

export type GenerateAudioInput = {
  description: string;
  seconds: number;
  seed?: number;
  output_path?: string;
  workspace_root?: string;
};

export type FetchAudioResultInput = {
  task_id: string;
  output_path?: string;
  workspace_root?: string;
};

// Codex has to copy the description exactly, and a model may drop what it does not
// see. By then, the generation is paid for.
const OUTER_WHITE_SPACE = /^\s|\s$/;

// Many blank lines or spaces can push the rest of the description out of view. The
// joining characters that are allowed below are blank, too, and so is U+2800, the
// braille pattern without dots.
const LONG_BLANK = /[\s\u200c\u200d\ufe0f\u2800]{4}/u;

/**
 * Whether a line looks like the one that names the task in a result. If the Sound
 * tool ever repeated the description, such a line would count as a second task.
 * Reads the lines as readTaskIds does: a pattern that skips the white space before
 * the label takes quadratic time on blank lines.
 */
export function hasTaskIdLine(value: string): boolean {
  return value.split("\n").some((line) => line.trim().startsWith("Task ID:"));
}

// The user approves the description as it is displayed, so nothing in it may be
// invisible: tag characters, for one, can spell out a whole hidden sentence.
// U+200C, U+200D and U+FE0F are allowed: some scripts and emoji need them.
const INVISIBLE = /(?![\u200c\u200d\ufe0f])\p{Default_Ignorable_Code_Point}/u;

export function hasInvisibleText(value: string): boolean {
  return (
    INVISIBLE.test(value) ||
    [...value].some(
      (character) => character !== "\n" && isUnsafeTextCharacter(character),
    )
  );
}

// With the `u` flag a surrogate pair is one code point, so this finds lone
// surrogates only: the same test as !value.isWellFormed(), which the ES2022
// library types do not declare.
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Ends the checks when it fails: no other rule has to cope with a text of any length. */
function rule(error: string): { error: string; abort: true } {
  return { error, abort: true };
}

const descriptionSchema = z
  .string()
  .min(1)
  .refine(
    (value) => [...value].length <= DESCRIPTION_MAX_CODE_POINTS,
    rule(`description must have at most ${DESCRIPTION_MAX_CODE_POINTS} characters`),
  )
  .refine(
    (value) => !LONE_SURROGATE.test(value),
    rule("description must be well-formed Unicode"),
  )
  .refine(
    (value) => !OUTER_WHITE_SPACE.test(value),
    rule("description must have no white space at either end"),
  )
  .refine(
    (value) => !LONG_BLANK.test(value),
    rule("description must have no more than three blank characters in a row"),
  )
  .refine(
    (value) => !hasInvisibleText(value),
    rule(
      "description must have no invisible or control characters other than line feeds",
    ),
  )
  .refine(
    (value) => !hasTaskIdLine(value),
    rule('description must have no line that begins with "Task ID:"'),
  );

function isWholeSteps(seconds: number): boolean {
  const steps = seconds * STEPS_PER_SECOND;
  return Math.abs(steps - Math.round(steps)) <= SECONDS_STEP_TOLERANCE;
}

const secondsSchema = z
  .number()
  .min(MIN_SECONDS)
  .max(MAX_SECONDS)
  .refine(isWholeSteps, {
    error: `seconds must be a multiple of ${SECONDS_STEP}`,
  })
  .overwrite(
    (seconds) => Math.round(seconds * STEPS_PER_SECOND) / STEPS_PER_SECOND,
  );

const outputFields = {
  output_path: z.string().min(1).max(OUTPUT_PATH_MAX).exactOptional(),
  workspace_root: z.string().min(1).max(WORKSPACE_ROOT_MAX).exactOptional(),
};

export const statusSchema = z.strictObject({});

export const generateAudioSchema = z.strictObject({
  description: descriptionSchema,
  seconds: secondsSchema,
  seed: z.number().int().min(0).max(MAX_SEED).exactOptional(),
  ...outputFields,
}) satisfies z.ZodType<GenerateAudioInput>;

export const fetchAudioResultSchema = z.strictObject({
  task_id: z.string().regex(TASK_ID_PATTERN),
  ...outputFields,
}) satisfies z.ZodType<FetchAudioResultInput>;
