import { z } from "zod";
import { MAX_SEED, TASK_ID_PATTERN } from "./limits.ts";

const DESCRIPTION_MAX_CODE_POINTS = 2000;
const MIN_SECONDS = 0.1;
const MAX_SECONDS = 180;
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
  });

function isWholeTenths(seconds: number): boolean {
  const tenths = seconds * 10;
  return Math.abs(tenths - Math.round(tenths)) <= SECONDS_STEP_TOLERANCE;
}

const secondsSchema = z
  .number()
  .min(MIN_SECONDS)
  .max(MAX_SECONDS)
  .refine(isWholeTenths, { error: "seconds must be a multiple of 0.1" })
  .overwrite((seconds) => Math.round(seconds * 10) / 10);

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
