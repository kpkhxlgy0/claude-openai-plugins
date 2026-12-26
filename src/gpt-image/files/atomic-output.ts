import { AppError } from "../errors.ts";
import { detectOutputImageFormat } from "../images/detect-format.ts";
import { inspectOutputImage } from "../images/inspect-output.ts";
import { decodeStrictBase64 } from "../images/strict-base64.ts";
import {
  MAX_IMAGE_BYTES,
  type OutputImageFormat,
  type OutputImageInfo,
} from "../images/types.ts";
import {
  assertOutputExtension,
  publishBytes,
  resolvePublicationOperations,
  type OutputPublicationOperations,
  type PublicationWarning,
  type PublishedFile,
} from "../../shared/files/atomic-publish.ts";
import type { ResolvedOutputPath } from "../../shared/files/workspace-paths.ts";

export type { OutputPublicationOperations, PublicationWarning };

export interface PublishOutputOptions {
  output: ResolvedOutputPath;
  base64: string;
  format: OutputImageFormat;
  signal?: AbortSignal;
}

export type PublishedImage = PublishedFile<OutputImageInfo>;

export type OutputPublisher = (
  options: PublishOutputOptions,
) => Promise<PublishedImage>;

const TEMP_PREFIX = ".gpt-image-";

const OUTPUT_EXTENSIONS: Readonly<Record<OutputImageFormat, readonly string[]>> = {
  png: [".png"],
  webp: [".webp"],
  jpeg: [".jpeg", ".jpg"],
  gif: [".gif"],
  svg: [".svg"],
};

// Fails closed if a caller passes a format outside the union at runtime: no
// extension is allowed for it.
function allowedExtensions(format: OutputImageFormat): readonly string[] {
  return Object.hasOwn(OUTPUT_EXTENSIONS, format) ? OUTPUT_EXTENSIONS[format] : [];
}

async function inspectProviderSnapshot(
  storedBytes: Buffer,
  format: OutputImageFormat,
): Promise<OutputImageInfo> {
  try {
    return await inspectOutputImage(storedBytes, format);
  } catch (error) {
    if (error instanceof AppError && error.code === "INPUT_FILE_INVALID") {
      // Only plugin-defined format names reach the message, never provider
      // text. `detected` comes from the plugin's own signature check, and
      // `format` is caller input already restricted to the five format names
      // before any provider bytes are decoded: allowedExtensions returns an
      // empty list for any other value, so the extension check rejects it.
      const detected = detectOutputImageFormat(storedBytes);
      if (detected !== undefined && detected !== format) {
        throw new AppError(
          "INVALID_PROVIDER_RESPONSE",
          `Provider returned ${detected} output, but ${format} was requested`,
        );
      }
      throw new AppError(
        "INVALID_PROVIDER_RESPONSE",
        "Provider image payload failed validation",
      );
    }
    throw error;
  }
}

async function publishOutputWithOperations(
  options: PublishOutputOptions,
  operations: OutputPublicationOperations,
): Promise<PublishedImage> {
  options.signal?.throwIfAborted();
  assertOutputExtension(
    options.output,
    allowedExtensions(options.format),
    "Output filename extension must match the requested image format",
  );
  const bytes = decodeStrictBase64(options.base64, MAX_IMAGE_BYTES);
  return publishBytes(
    {
      output: options.output,
      bytes,
      tempPrefix: TEMP_PREFIX,
      validateStored: (stored) => inspectProviderSnapshot(stored, options.format),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    operations,
  );
}

export function createOutputPublisher(
  overrides: Partial<OutputPublicationOperations> = {},
): OutputPublisher {
  const operations = resolvePublicationOperations(overrides);
  return (options) => publishOutputWithOperations(options, operations);
}

export const publishOutput: OutputPublisher = createOutputPublisher();
