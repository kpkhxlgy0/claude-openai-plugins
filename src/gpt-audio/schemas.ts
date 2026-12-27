import { z } from "zod";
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

// C0, DEL and C1 control characters, except a line feed.
const FORBIDDEN_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

// Codex has to copy the description exactly, and a model may drop what it does not
// see. By then, the generation is paid for.
const OUTER_WHITE_SPACE = /^\s|\s$/;

// Zero-width space, word joiner, byte-order mark and bidirectional controls. The
// latter also make a text look different from what it is. U+200C and U+200D are
// allowed: some scripts and emoji need them.
const FORBIDDEN_INVISIBLE =
  /[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;

// With the `u` flag a surrogate pair is one code point, so this finds lone
// surrogates only: the same test as !value.isWellFormed(), which the ES2022
// library types do not declare.
const LONE_SURROGATE = /\p{Surrogate}/u;

const descriptionSchema = z
  .string()
  .min(1)
  .refine((value) => [...value].length <= DESCRIPTION_MAX_CODE_POINTS, {
    error: `description must have at most ${DESCRIPTION_MAX_CODE_POINTS} characters`,
  })
  .refine((value) => !LONE_SURROGATE.test(value), {
    error: "description must be well-formed Unicode",
  })
  .refine((value) => !FORBIDDEN_CONTROL.test(value), {
    error: "description must not contain control characters other than line feeds",
  })
  .refine((value) => !OUTER_WHITE_SPACE.test(value), {
    error: "description must have no white space at either end",
  })
  .refine((value) => !FORBIDDEN_INVISIBLE.test(value), {
    error:
      "description must have no zero-width or bidirectional control characters",
  });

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
